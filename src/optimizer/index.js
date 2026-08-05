import { db } from '../db/connection.js';
import { initDb } from '../db/connection.js';
import { setting, numSetting } from '../db/settings.js';
import { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, TELEGRAM_TOPIC_ID } from '../config.js';
import { analyzeWindow } from './analyze.js';
import { evaluateRules, MIN_TOTAL_SAMPLE } from './rules.js';
import { applyAction } from './apply.js';

// ── Autonomous optimizer loop ────────────────────────────────────────────
// Run from cron. Each cycle:
//   1. Reads the window of closed positions since last run (or fallback window)
//   2. Computes metrics (net PnL, SL gap, per-source performance)
//   3. Evaluates rules → at most ONE action applied per cycle
//   4. Notifies Telegram when a change is made (or every cycle if enabled)
// Settings-driven: optimizer_enabled, optimizer_window_minutes, optimizer_cooldown_minutes.

const DEFAULT_WINDOW_MIN = 60;

export async function runOptimizerCycle({ force = false } = {}) {
  initDb();
  if (!numSetting('optimizer_enabled', 1)) {
    return { status: 'disabled' };
  }

  const windowMin = numSetting('optimizer_window_minutes', DEFAULT_WINDOW_MIN);
  const lastRunAt = Number(setting('optimizer_last_run_at', '0'));
  const sinceMs = lastRunAt > 0 && !force
    ? lastRunAt
    : Date.now() - windowMin * 60 * 1000;

  const metrics = analyzeWindow({ sinceMs });
  if (metrics.total === 0) {
    return { status: 'no_data', sinceMs };
  }

  const { action, reason } = evaluateRules(metrics);
  const result = { status: 'ok', metrics, action, reason, sinceMs };

  if (action) {
    const applied = applyAction(action, reason, metrics);
    result.applied = applied;
    await notifyChange(applied, metrics);
  } else if (numSetting('optimizer_notify_every_cycle', 0)) {
    await notifyNoChange(metrics, reason);
  }

  // Only stamp when the window was large enough to conclude — otherwise the
  // old stamp is kept so the window widens next cycle and accumulates data.
  if (metrics.total >= MIN_TOTAL_SAMPLE) {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('optimizer_last_run_at', String(Date.now()));
  }

  return result;
}

// ── Notifications (direct API call — does NOT touch the polling bot) ────
async function sendTelegramRaw(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  try {
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
    const body = {
      chat_id: TELEGRAM_CHAT_ID,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(TELEGRAM_TOPIC_ID ? { message_thread_id: Number(TELEGRAM_TOPIC_ID) } : {}),
    };
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    console.log(`[optimizer] telegram notify failed: ${err.message}`);
  }
}

function fmtMetrics(m) {
  const lines = [
    `📊 <b>Optimizer cycle</b>`,
    '',
    `Closed: <b>${m.total}</b> · Net PnL: <b>${m.netPnlPct.toFixed(1)}%</b> · Win rate: <b>${m.winRate.toFixed(0)}%</b>`,
  ];
  if (m.sl.count > 0) {
    lines.push(`SL: ${m.sl.count} exits · avg <b>${m.sl.avgExit.toFixed(1)}%</b> vs trigger ${m.sl.avgTrigger.toFixed(1)}% (gap ${m.sl.gap.toFixed(1)})`);
  }
  const reasons = Object.entries(m.byExitReason)
    .map(([r, s]) => `${r}: ${s.count} (${s.avgPnl.toFixed(1)}%)`)
    .join(' · ');
  if (reasons) lines.push(`Exits: ${reasons}`);
  return lines.join('\n');
}

async function notifyChange(applied, metrics) {
  const lines = [
    fmtMetrics(metrics),
    '',
    `⚙️ <b>Change applied:</b> <code>${applied.knob}</code>`,
    `  ${applied.before} → <b>${applied.after}</b>`,
    `Reason: ${applied.reason}`,
  ];
  await sendTelegramRaw(lines.join('\n'));
}

async function notifyNoChange(metrics, reason) {
  await sendTelegramRaw(`${fmtMetrics(metrics)}\n\nℹ️ No change: ${reason}`);
}

// Allow standalone CLI: node src/optimizer/index.js [--force]
const isMain = process.argv[1] && process.argv[1].endsWith('optimizer/index.js');
if (isMain) {
  const force = process.argv.includes('--force');
  runOptimizerCycle({ force }).then((res) => {
    console.log(JSON.stringify({ ...res, metrics: undefined }, null, 2));
    if (res.metrics) {
      console.log(JSON.stringify(res.metrics, null, 2));
    }
  }).catch((err) => {
    console.error('[optimizer] cycle failed:', err);
    process.exit(1);
  });
}
