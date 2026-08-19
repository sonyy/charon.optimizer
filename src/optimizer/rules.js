import { setting, numSetting } from '../db/settings.js';

// ── Tunable knob registry ────────────────────────────────────────────────
// Every knob the optimizer may touch, with safe bounds. The optimizer only
// moves within these bounds and only one step per cycle.
export const KNOBS = {
  position_check_concurrency: {
    min: 5, max: 50, step: 5, label: 'position check concurrency',
    desc: 'parallel workers per monitor pass — higher = faster pass = smaller SL gap',
  },
  atr_sl_floor_percent: {
    min: -20, max: -8, step: 2, label: 'ATR SL floor',
    desc: 'floor for dynamic stop loss (closer to 0 = tighter SL trigger)',
  },
  sideways_timeout_minutes: {
    min: 5, max: 15, step: 1, label: 'sideways timeout',
    desc: 'exit stuck positions with |pnl|<2% after N minutes',
  },
  max_hold_ms_degen: {
    min: 600000, max: 1800000, step: 300000, label: 'degen max hold',
    desc: 'max hold for degen strategy (ms) — lower = cut MAX_HOLD bleed earlier',
  },
  min_fee_claim_sol: {
    min: 0, max: 10, step: 1, label: 'min fee claim SOL',
    desc: 'minimum distributed fee SOL for fee_claim candidates (filters weak fee_trending)',
  },
};

// ── Rule evaluation ──────────────────────────────────────────────────────
// Returns a single recommended action (or null). Rules are ordered by
// impact. Only the highest-priority applicable rule fires per cycle.
// All rules require minimum sample sizes to avoid overfitting noise.

export const MIN_TOTAL_SAMPLE = 5;  // min closed positions in window to act (lowered from 20 — 90-min windows rarely hit 20)
const MIN_SL_SAMPLE = 5;           // min SL exits to act on SL gap
const MIN_SOURCE_SAMPLE = 5;       // min per-source sample to blacklist/tune source
const MIN_MAXHOLD_SAMPLE = 4;      // min MAX_HOLD exits to act on bleed

function cooldownActive(knob, cooldownMin) {
  const last = Number(setting(`optimizer_last_${knob}`, '0'));
  return last > 0 && (Date.now() - last) < cooldownMin * 60 * 1000;
}

export function evaluateRules(metrics, opts = {}) {
  const cooldownMin = opts.cooldownMin ?? numSetting('optimizer_cooldown_minutes', 120);
  const disabledSources = (setting('optimizer_disabled_sources', '') || '')
    .split(',').map(s => s.trim()).filter(Boolean);

  if (metrics.total < MIN_TOTAL_SAMPLE) {
    return { action: null, reason: `window too small (${metrics.total} < ${MIN_TOTAL_SAMPLE})` };
  }

  const manuallyBlocked = (setting('manual_source_blacklist', '') || '')
    .split(',').map(x => x.trim()).filter(Boolean);

  // RULE 0 (watchdog) — Self-review: unblock sources that are net positive over
  // 24h OR have a proven all-time track record. Prevents a short-window mistake
  // from standing permanently (2026-08-03: pumpfun_pregrad +204 pts / 77 pos was
  // blocked on a 90-min drawdown; 2026-08-19: +5194 pts / 1571 pos killed by 24h drawdown).
  for (const src of disabledSources) {
    if (manuallyBlocked.includes(src)) continue;
    const long = metrics.bySourceLong?.[src];
    const allTime = metrics.bySourceAllTime?.[src];

    // Unblock if 24h is profitable
    if (long && long.count >= MIN_SOURCE_SAMPLE && long.avgPnl > 1) {
      const next = disabledSources.filter(s => s !== src).join(',');
      return {
        action: { knob: 'disabled_sources', value: next },
        reason: `watchdog: "${src}" net +${long.avgPnl.toFixed(1)}% over 24h (n=${long.count}) — blacklist was a short-window mistake, unblocking`,
      };
    }

    // Unblock if all-time track record is strong (100+ trades, positive avg)
    if (allTime && allTime.count >= 100 && allTime.avgPnl > 2) {
      const next = disabledSources.filter(s => s !== src).join(',');
      return {
        action: { knob: 'disabled_sources', value: next },
        reason: `watchdog: "${src}" all-time +${allTime.avgPnl.toFixed(1)}% avg (n=${allTime.count}) — proven profit engine, unblocking despite 24h drawdown`,
      };
    }
  }

  // Do-no-harm gate (2026-08-03): net-profitable window → skip loss-tuning rules
  // (RULE 1/2/3/5). RULE 0 watchdog + RULE 4 blacklist (24h-guarded) stay active.
  const netProfitable = metrics.netPnlPct > 0;

  // RULE 4 (first) — Source blacklist. Reordered ahead of SL-gap tuning (review 2026-08-03):
  // blocking a losing source removes the SL-gap driver entirely. Threshold WR<40/avgPnl<-3
  // (was 25/-5) so chronic bleeders like dual_source (WR 38.9, avg -4.0) get caught.
  // Long-horizon guard (review 2026-08-03): only blacklist when the source is ALSO net
  // negative over the trailing 24h — prevents a short-window drawdown from killing a
  // profitable engine (pumpfun_pregrad was wrongly blacklisted at 90-min WR 21% while
  // +204 pts / 77 pos over prior 9h).
  // All-time guard (2026-08-19): never blacklist a source with 100+ all-time trades
  // and positive avg PnL — protects proven profit engines from multi-day drawdowns.
  for (const [src, s] of Object.entries(metrics.bySource)) {
    if (s.count < MIN_SOURCE_SAMPLE) continue;
    if (disabledSources.includes(src)) continue;
    if (manuallyBlocked.includes(src)) continue;

    const allTime = metrics.bySourceAllTime?.[src];
    if (allTime && allTime.count >= 100 && allTime.avgPnl > 1) continue;

    const long = metrics.bySourceLong?.[src];
    if (long && long.avgPnl >= 0) continue;
    if (s.winRate < 40 && s.avgPnl < -3) {
      const next = [...disabledSources, src].join(',');
      return {
        action: { knob: 'disabled_sources', value: next },
        reason: `source "${src}" loses ${s.winRate.toFixed(0)}% win rate, avg ${s.avgPnl.toFixed(1)}% (n=${s.count}) — blacklisting`,
      };
    }
  }

  // RULE 1 — SL gap too deep: exits land far below the effective trigger.
  // Root cause = pass latency (concurrency) + trigger floor. Tighten both,
  // one step per cycle. Uses gapNoRug (rug tail excluded) so rug crashes don't
  // trigger a wrong-direction floor-tightening loop (review 2026-08-03).
  if (!netProfitable && metrics.sl.count >= MIN_SL_SAMPLE) {
    const gap = metrics.sl.gapNoRug ?? metrics.sl.gap;
    if (gap !== null && gap < -8) {
      const concurrency = numSetting('position_check_concurrency', 5);
      if (concurrency < KNOBS.position_check_concurrency.max && !cooldownActive('position_check_concurrency', cooldownMin)) {
        return {
          action: {
            knob: 'position_check_concurrency',
            value: Math.min(concurrency + KNOBS.position_check_concurrency.step, KNOBS.position_check_concurrency.max),
          },
          reason: `SL gap ${gap.toFixed(1)} pts (avg exit ${metrics.sl.avgExitNoRug?.toFixed(1) ?? metrics.sl.avgExit.toFixed(1)}% vs trigger ${metrics.sl.avgTriggerNoRug?.toFixed(1) ?? metrics.sl.avgTrigger.toFixed(1)}%, rug tail excluded) — raising concurrency to shrink pass latency`,
        };
      }
      // If concurrency is maxed/cooldown, tighten the trigger floor instead
      const floor = numSetting('atr_sl_floor_percent', -20);
      if (floor < KNOBS.atr_sl_floor_percent.max && !cooldownActive('atr_sl_floor_percent', cooldownMin)) {
        return {
          action: {
            knob: 'atr_sl_floor_percent',
            value: Math.min(floor + KNOBS.atr_sl_floor_percent.step, KNOBS.atr_sl_floor_percent.max),
          },
          reason: `SL gap ${gap.toFixed(1)} pts persists at concurrency ${concurrency} — tightening SL floor ${floor}% → ${floor + KNOBS.atr_sl_floor_percent.step}%`,
        };
      }
    }
  }

  // RULE 2 — MAX_HOLD bleed: positions held to max_hold exit deep in the red.
  const maxHold = metrics.byExitReason['MAX_HOLD'];
  if (!netProfitable && maxHold && maxHold.count >= MIN_MAXHOLD_SAMPLE && maxHold.avgPnl < -4) {
    const current = numSetting('max_hold_ms_degen', 1800000);
    if (current > KNOBS.max_hold_ms_degen.min && !cooldownActive('max_hold_ms_degen', cooldownMin)) {
      return {
        action: {
          knob: 'max_hold_ms_degen',
          value: Math.max(current - KNOBS.max_hold_ms_degen.step, KNOBS.max_hold_ms_degen.min),
        },
        reason: `MAX_HOLD bleed avg ${maxHold.avgPnl.toFixed(1)}% (n=${maxHold.count}) — cutting degen max hold ${Math.round(current / 60000)}m → ${Math.round((current - KNOBS.max_hold_ms_degen.step) / 60000)}m`,
      };
    }
  }

  // RULE 3 — Sideways timeout: ensure it's enabled once MAX_HOLD bleed is handled
  const sideways = metrics.byExitReason['SIDEWAYS_TIMEOUT'];
  const sidewaysSetting = numSetting('sideways_timeout_minutes', 0);
  if (!netProfitable && sidewaysSetting < KNOBS.sideways_timeout_minutes.min && !cooldownActive('sideways_timeout_minutes', cooldownMin)) {
    return {
      action: { knob: 'sideways_timeout_minutes', value: KNOBS.sideways_timeout_minutes.min },
      reason: 'sideways timeout disabled — enabling to exit stuck positions before MAX_HOLD bleed',
    };
  }
  if (!netProfitable && sideways && sideways.count >= MIN_MAXHOLD_SAMPLE && sideways.avgPnl < -4) {
    const current = numSetting('sideways_timeout_minutes', 10);
    if (current > KNOBS.sideways_timeout_minutes.min && !cooldownActive('sideways_timeout_minutes', cooldownMin)) {
      return {
        action: {
          knob: 'sideways_timeout_minutes',
          value: Math.max(current - KNOBS.sideways_timeout_minutes.step, KNOBS.sideways_timeout_minutes.min),
        },
        reason: `SIDEWAYS_TIMEOUT exits still bleeding avg ${sideways.avgPnl.toFixed(1)}% (n=${sideways.count}) — lowering timeout`,
      };
    }
  }

  // RULE 5 — Fee claim filter: fee_trending underperforms → raise min fee claim
  const feeTrending = metrics.bySource['fee_trending'];
  if (!netProfitable && feeTrending && feeTrending.count >= MIN_SOURCE_SAMPLE && feeTrending.avgPnl < -4) {
    const current = numSetting('min_fee_claim_sol', 0);
    if (current < KNOBS.min_fee_claim_sol.max && !cooldownActive('min_fee_claim_sol', cooldownMin)) {
      return {
        action: {
          knob: 'min_fee_claim_sol',
          value: Math.min(current + KNOBS.min_fee_claim_sol.step, KNOBS.min_fee_claim_sol.max),
        },
        reason: `fee_trending avg ${feeTrending.avgPnl.toFixed(1)}% (n=${feeTrending.count}) — raising min fee claim ${current} → ${current + KNOBS.min_fee_claim_sol.step} SOL`,
      };
    }
  }

  return { action: null, reason: netProfitable ? 'no rule fired (net profitable — config working, no change)' : 'no rule fired' };
}
