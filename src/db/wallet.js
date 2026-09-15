import { db } from './connection.js';
import { setting, setSetting, numSetting, boolSetting } from './settings.js';
import { now } from '../utils.js';

export function walletInitial() {
  return numSetting('dry_run_wallet_initial_sol', 1);
}

export function walletBalance() {
  return numSetting('dry_run_wallet_balance_sol', walletInitial());
}

export function walletEpochMs() {
  return numSetting('dry_run_wallet_epoch_ms', 0);
}

export function tryDebit(sol) {
  return db.transaction(() => {
    const current = walletBalance();
    if (current + 1e-9 < sol) {
      return false;
    }
    const newBalance = (current - sol).toFixed(9);
    setSetting('dry_run_wallet_balance_sol', newBalance);
    // Epoch starts at the first funded trade so all-time counts align with wallet activity.
    if (walletEpochMs() <= 0) setSetting('dry_run_wallet_epoch_ms', now());
    return true;
  })();
}

export function credit(sol) {
  return db.transaction(() => {
    const newBalance = (walletBalance() + sol).toFixed(9);
    setSetting('dry_run_wallet_balance_sol', newBalance);
  })();
}

export function resetWallet() {
  return db.transaction(() => {
    const initial = walletInitial();
    setSetting('dry_run_wallet_balance_sol', initial.toFixed(9));
    setSetting('dry_run_wallet_epoch_ms', now());
    setSetting('dry_run_wallet_skip_count', '0');
    db.prepare(`UPDATE dry_run_positions SET status='closed', closed_at_ms=? WHERE status='open'`).run(now());
  })();
}

export function incrementSkip() {
  return db.transaction(() => {
    const current = numSetting('dry_run_wallet_skip_count', 0);
    setSetting('dry_run_wallet_skip_count', (current + 1).toString());
  })();
}

export function walletLockedSol(epochMs = null) {
  const bound = epochMs ?? walletEpochMs();
  if (bound <= 0) return 0;
  const result = db.prepare(
    `SELECT COALESCE(SUM(size_sol),0) AS locked FROM dry_run_positions WHERE status='open' AND opened_at_ms >= ?`
  ).get(bound);
  return Number(result.locked);
}

export function walletOpenCount(epochMs = null) {
  const bound = epochMs ?? walletEpochMs();
  if (bound <= 0) return 0;
  const result = db.prepare(
    `SELECT COUNT(*) AS open_count FROM dry_run_positions WHERE status='open' AND opened_at_ms >= ?`
  ).get(bound);
  return Number(result.open_count);
}

export function walletSummary() {
  const epochMs = walletEpochMs();
  const nowMs = now();
  const initial = walletInitial();
  const balance = walletBalance();
  const locked = walletLockedSol(epochMs);
  const skipCount = numSetting('dry_run_wallet_skip_count', 0);
  const openCount = walletOpenCount(epochMs);

  return {
    initial,
    balance,
    pnl: balance - initial,
    locked,
    openCount,
    skipCount,
    epochMs: epochMs > 0 ? epochMs : null,
    nowMs,
  };
}