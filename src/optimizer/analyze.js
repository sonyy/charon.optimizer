import { db } from '../db/connection.js';

// Analyze closed positions in a time window and produce metrics the rules engine can act on.
// Pure read-only queries — never mutates anything.
export function analyzeWindow({ sinceMs }) {
  const rows = db.prepare(`
    SELECT p.id, p.exit_reason, p.pnl_percent, p.pnl_sol, p.sl_percent, p.tp_percent, p.closed_at_ms, p.strategy_id,
           c.signal_key,
           t.payload_json AS sell_payload
    FROM dry_run_positions p
    LEFT JOIN candidates c ON c.id = p.candidate_id
    LEFT JOIN dry_run_trades t ON t.position_id = p.id AND t.side = 'sell'
    WHERE p.status = 'closed' AND p.closed_at_ms >= ?
  `).all(sinceMs);

  // Long-horizon (24h) per-source aggregates — prevents blacklisting a source
  // on a short-window drawdown (review 2026-08-03: pumpfun_pregrad was wrongly
  // blacklisted at 90-min WR 21% while +204 pts / 77 pos over prior 9h).
  const longRows = db.prepare(`
    SELECT c.signal_key, p.pnl_percent
    FROM dry_run_positions p
    LEFT JOIN candidates c ON c.id = p.candidate_id
    WHERE p.status = 'closed' AND p.closed_at_ms >= ?
  `).all(sinceMs - 24 * 3600 * 1000);

  // All-time per-source aggregates — prevents the optimizer from permanently
  // killing a proven profit engine on a multi-day drawdown (2026-08-19:
  // pumpfun_pregrad +5194 pts / 1571 pos was blacklisted on a 24h drawdown).
  const allTimeRows = db.prepare(`
    SELECT c.signal_key, p.pnl_percent
    FROM dry_run_positions p
    LEFT JOIN candidates c ON c.id = p.candidate_id
    WHERE p.status = 'closed'
  `).all();

  const metrics = {
    total: rows.length,
    netPnlPct: 0,
    netPnlSol: 0,
    wins: 0,
    winRate: 0,
    byExitReason: {},
    bySource: {},
    sl: { count: 0, sumPnl: 0, avgExit: null, avgTrigger: null, gap: null },
  };

  for (const r of rows) {
    const pnl = Number(r.pnl_percent) || 0;
    const pnlSol = Number(r.pnl_sol) || 0;
    metrics.netPnlPct += pnl;
    metrics.netPnlSol += pnlSol;
    if (pnl > 0) metrics.wins++;

    // Exit reason breakdown
    const reason = r.exit_reason || 'UNKNOWN';
    metrics.byExitReason[reason] = metrics.byExitReason[reason] || { count: 0, sumPnl: 0 };
    metrics.byExitReason[reason].count++;
    metrics.byExitReason[reason].sumPnl += pnl;

    // Source breakdown from signal_key prefix (e.g. "fee_trending:...", "pumpfun_pregrad:...")
    const signalKey = r.signal_key || '';
    const src = signalKey.includes(':') ? signalKey.slice(0, signalKey.indexOf(':')) : (signalKey || 'unknown');
    metrics.bySource[src] = metrics.bySource[src] || { count: 0, sumPnl: 0, wins: 0 };
    metrics.bySource[src].count++;
    metrics.bySource[src].sumPnl += pnl;
    if (pnl > 0) metrics.bySource[src].wins++;

    // SL gap: how deep exits land relative to the effective trigger
    if (r.exit_reason === 'SL') {
      let trigger = Number(r.sl_percent) || 0;
      try {
        const payload = r.sell_payload ? JSON.parse(r.sell_payload) : null;
        if (payload && Number.isFinite(Number(payload.effectiveSlPercent))) {
          trigger = Number(payload.effectiveSlPercent);
        }
      } catch (_) {}
      metrics.sl.count++;
      metrics.sl.sumPnl += pnl;
      metrics.sl.avgExit = metrics.sl.avgExit === null ? pnl : metrics.sl.avgExit + pnl;
      metrics.sl.avgTrigger = metrics.sl.avgTrigger === null ? trigger : metrics.sl.avgTrigger + trigger;

      // gapNoRug: exclude rug-tail exits (pnl <= -40%, crashes no SL tuning can prevent)
      // so rules act on latency gap, not the rug-distorted mean (review 2026-08-03).
      if (pnl > -40) {
        metrics.sl.gapNoRugCount = (metrics.sl.gapNoRugCount || 0) + 1;
        metrics.sl.avgExitNoRug = metrics.sl.avgExitNoRug === undefined ? pnl : metrics.sl.avgExitNoRug + pnl;
        metrics.sl.avgTriggerNoRug = metrics.sl.avgTriggerNoRug === undefined ? trigger : metrics.sl.avgTriggerNoRug + trigger;
      }
    }
  }

  if (metrics.total > 0) {
    metrics.winRate = (metrics.wins / metrics.total) * 100;
  }
  metrics.bySourceLong = {};
  for (const r of longRows) {
    const signalKey = r.signal_key || '';
    const src = signalKey.includes(':') ? signalKey.slice(0, signalKey.indexOf(':')) : (signalKey || 'unknown');
    metrics.bySourceLong[src] = metrics.bySourceLong[src] || { count: 0, sumPnl: 0 };
    metrics.bySourceLong[src].count++;
    metrics.bySourceLong[src].sumPnl += Number(r.pnl_percent) || 0;
  }
  for (const src of Object.keys(metrics.bySourceLong)) {
    const s = metrics.bySourceLong[src];
    s.avgPnl = s.sumPnl / s.count;
  }

  metrics.bySourceAllTime = {};
  for (const r of allTimeRows) {
    const signalKey = r.signal_key || '';
    const src = signalKey.includes(':') ? signalKey.slice(0, signalKey.indexOf(':')) : (signalKey || 'unknown');
    metrics.bySourceAllTime[src] = metrics.bySourceAllTime[src] || { count: 0, sumPnl: 0, wins: 0 };
    metrics.bySourceAllTime[src].count++;
    metrics.bySourceAllTime[src].sumPnl += Number(r.pnl_percent) || 0;
    if ((Number(r.pnl_percent) || 0) > 0) metrics.bySourceAllTime[src].wins++;
  }
  for (const src of Object.keys(metrics.bySourceAllTime)) {
    const s = metrics.bySourceAllTime[src];
    s.avgPnl = s.sumPnl / s.count;
    s.winRate = (s.wins / s.count) * 100;
  }
  for (const reason of Object.keys(metrics.byExitReason)) {
    metrics.byExitReason[reason].avgPnl = metrics.byExitReason[reason].sumPnl / metrics.byExitReason[reason].count;
  }
  for (const src of Object.keys(metrics.bySource)) {
    const s = metrics.bySource[src];
    s.avgPnl = s.sumPnl / s.count;
    s.winRate = (s.wins / s.count) * 100;
  }
  if (metrics.sl.count > 0) {
    metrics.sl.avgExit = metrics.sl.avgExit / metrics.sl.count;
    metrics.sl.avgTrigger = metrics.sl.avgTrigger / metrics.sl.count;
    metrics.sl.gap = metrics.sl.avgExit - metrics.sl.avgTrigger; // negative = deeper than trigger
    if (metrics.sl.gapNoRugCount > 0) {
      metrics.sl.avgExitNoRug = metrics.sl.avgExitNoRug / metrics.sl.gapNoRugCount;
      metrics.sl.avgTriggerNoRug = metrics.sl.avgTriggerNoRug / metrics.sl.gapNoRugCount;
      metrics.sl.gapNoRug = metrics.sl.avgExitNoRug - metrics.sl.avgTriggerNoRug;
    }
  }

  return metrics;
}
