import { db } from '../db/connection.js';
import { setSetting, numSetting, setting, updateStrategyConfig, strategyById } from '../db/settings.js';
import { now, json } from '../utils.js';

// Apply a single optimizer action. Logs to optimizer_actions table + sends Telegram.
// Each action is stamped with before/after values for auditability.

export function applyAction(action, reason, metrics) {
  if (!action?.knob) return { applied: false, message: 'no action' };
  const knob = action.knob;
  const before = currentValue(knob);
  const after = action.value;

  // ── Apply by knob ──────────────────────────────────────────────────────
  switch (knob) {
    case 'position_check_concurrency':
    case 'atr_sl_floor_percent':
    case 'sideways_timeout_minutes':
      setSetting(knob, String(after));
      break;
    case 'max_hold_ms_degen':
    case 'min_fee_claim_sol': {
      // filterCandidate reads these from degen strategy config_json, not the settings
      // table — patch config in place so the knob takes effect (review 2026-08-03).
      const strat = strategyById('degen');
      if (strat) {
        updateStrategyConfig('degen', { ...strat, ...(knob === 'max_hold_ms_degen' ? { max_hold_ms: Number(after) } : { min_fee_claim_sol: Number(after) }) });
      }
      // Also persist as a setting so the optimizer knows the current value
      setSetting(knob, String(after));
      break;
    }
    case 'disabled_sources':
      setSetting('optimizer_disabled_sources', String(after));
      break;
    default:
      return { applied: false, message: `unknown knob ${knob}` };
  }

  // ── Cooldown stamp ─────────────────────────────────────────────────────
  setSetting(`optimizer_last_${knob}`, String(now()));

  // ── Audit log ──────────────────────────────────────────────────────────
  logAction({ knob, before, after, reason, metrics });

  return { applied: true, knob, before, after, reason };
}

function currentValue(knob) {
  switch (knob) {
    case 'max_hold_ms_degen':
      return strategyById('degen')?.max_hold_ms ?? numSetting(knob, 1800000);
    case 'min_fee_claim_sol':
      return strategyById('degen')?.min_fee_claim_sol ?? numSetting(knob, 0);
    case 'disabled_sources':
      return setting('optimizer_disabled_sources', '');
    default:
      return numSetting(knob, 0);
  }
}

export function logAction({ knob, before, after, reason, metrics }) {
  try {
    db.prepare(`
      INSERT INTO optimizer_actions (at_ms, knob, before_value, after_value, reason, window_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(now(), knob, String(before ?? ''), String(after ?? ''), String(reason || ''), json(metrics || {}));
  } catch (err) {
    console.log(`[optimizer] audit log failed: ${err.message}`);
  }
}

export function recentActions(limit = 10) {
  try {
    return db.prepare('SELECT * FROM optimizer_actions ORDER BY id DESC LIMIT ?').all(limit);
  } catch {
    return [];
  }
}
