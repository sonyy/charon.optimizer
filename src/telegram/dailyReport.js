import { bot } from './bot.js';
import { TELEGRAM_CHAT_ID, TELEGRAM_TOPIC_ID, DB_PATH } from '../config.js';
import { generateDailyCard } from '../visuals/dailyCard.js';
import { writeFileSync, unlinkSync } from 'fs';
import Database from 'better-sqlite3';
import { walletSummary } from '../db/wallet.js';
import { setting } from '../db/settings.js';
import { liveWalletBalanceLamports } from '../liveExecutor.js';
import { lamToSol } from '../utils.js';

export async function buildDailyReport() {
  const db = new Database(DB_PATH);
  try {
    const now = Date.now();
    const tradingMode = setting('trading_mode', 'dry_run');
    // 'confirm' mode also executes real swaps (human-gated live), so both count as real money.
    const isRealMoney = tradingMode !== 'dry_run';

    // Start of today in Jakarta time (UTC+7): midnight WIB = UTC midnight - 7h
    const wibOffset = 7 * 60 * 60 * 1000;
    const nowWIB = now + wibOffset;
    const todayWIBStart = Math.floor(nowWIB / 86400000) * 86400000; // midnight WIB in UTC+7 frame
    const startWIBmidnight = todayWIBStart - wibOffset; // convert back to UTC ms

    // Today's closes scoped to the mode's own rows (paper vs real money).
    const closed = db.prepare(`
      SELECT id, mint, symbol, status, opened_at_ms, closed_at_ms, pnl_sol, pnl_percent
      FROM dry_run_positions
      WHERE status = 'closed' AND closed_at_ms >= ?
        AND COALESCE(execution_mode, 'dry_run') = ?
      ORDER BY closed_at_ms DESC
    `).all(startWIBmidnight, isRealMoney ? 'live' : 'dry_run');

    const wallet = walletSummary();

    let allTimePnL;
    let allTime;
    let liveWalletBalance = null;
    if (isRealMoney) {
      allTime = db.prepare(`
        SELECT id, mint, symbol, status, opened_at_ms, closed_at_ms, pnl_sol, pnl_percent
        FROM dry_run_positions
        WHERE COALESCE(execution_mode, 'dry_run') = 'live'
        ORDER BY opened_at_ms ASC
      `).all();
      allTimePnL = allTime.filter(p => p.status === 'closed')
        .reduce((sum, p) => sum + (p.pnl_sol || 0), 0);
      try {
        liveWalletBalance = lamToSol(await liveWalletBalanceLamports());
      } catch (err) {
        console.error('[dailyReport] live wallet balance unavailable:', err.message);
        liveWalletBalance = null;
      }
    } else {
      const epochMs = wallet.epochMs || now;
      allTime = db.prepare(`
        SELECT id, mint, symbol, status, opened_at_ms, closed_at_ms, pnl_sol, pnl_percent
        FROM dry_run_positions
        WHERE opened_at_ms >= ?
      `).all(epochMs);
      allTimePnL = wallet.pnl;
    }
    const allTimeClosed = allTime.filter(p => p.status === 'closed');
    const allTimeOpen = allTime.filter(p => p.status === 'open');
    const allTimeWins = allTimeClosed.filter(p => (p.pnl_sol || 0) > 0).length;
    const allTimeLosses = allTimeClosed.filter(p => (p.pnl_sol || 0) <= 0).length;

    // pnlTrend baseline = 0; only epoch closes within the last 24h are accumulated.
    // The series thus shows realized PnL since the epoch (0 baseline) over the window.
    const cutoff24h = now - 24 * 60 * 60 * 1000;
    const pnlTrend = [{ ts: cutoff24h, sol: 0 }];
    for (const p of allTimeClosed
      .filter(p => (p.closed_at_ms || 0) >= cutoff24h)
      .sort((a, b) => (a.closed_at_ms || 0) - (b.closed_at_ms || 0))) {
      pnlTrend.push({ ts: p.closed_at_ms, sol: pnlTrend[pnlTrend.length - 1].sol + (p.pnl_sol || 0) });
    }
    if (pnlTrend[pnlTrend.length - 1].ts < now) {
      pnlTrend.push({ ts: now, sol: pnlTrend[pnlTrend.length - 1].sol });
    }

    const totalTrades = closed.length;
    const wins = closed.filter(p => (p.pnl_sol || 0) > 0).length;
    const losses = closed.filter(p => (p.pnl_sol || 0) <= 0).length;
    const winRate = totalTrades > 0 ? (wins / totalTrades * 100) : 0;
    const pnlSol = closed.reduce((sum, p) => sum + (p.pnl_sol || 0), 0);
    const pnlPercent = totalTrades > 0
      ? closed.reduce((sum, p) => sum + (p.pnl_percent || 0), 0) / totalTrades
      : 0;

    const sorted = [...closed].sort((a, b) => (b.pnl_percent || 0) - (a.pnl_percent || 0));
    const bestTrade = totalTrades > 0
      ? { pnlPercent: sorted[0].pnl_percent || 0, symbol: sorted[0].symbol || sorted[0].mint }
      : null;
    const worstTrade = totalTrades > 0
      ? { pnlPercent: sorted[sorted.length - 1].pnl_percent || 0, symbol: sorted[sorted.length - 1].symbol || sorted[sorted.length - 1].mint }
      : null;

    const winTrades = closed.filter(p => (p.pnl_sol || 0) > 0);
    const lossTrades = closed.filter(p => (p.pnl_sol || 0) <= 0);
    const avgWin = winTrades.length > 0
      ? winTrades.reduce((s, p) => s + (p.pnl_percent || 0), 0) / winTrades.length
      : 0;
    const avgLoss = lossTrades.length > 0
      ? lossTrades.reduce((s, p) => s + (p.pnl_percent || 0), 0) / lossTrades.length
      : 0;
    const riskReward = avgLoss !== 0 ? Math.abs(avgWin / avgLoss) : 0;

    return {
      totalTrades,
      wins,
      losses,
      winRate,
      pnlSol,
      pnlPercent,
      allTimePnL,
      allTimeTrades: allTime.length,
      allTimeOpen: allTimeOpen.length,
      allTimeClosed: allTimeClosed.length,
      allTimeWins,
      allTimeLosses,
      pnlTrend,
      bestTrade,
      worstTrade,
      avgWin,
      avgLoss,
      riskReward,
      tradingMode,
      liveWalletBalance,
      walletBalance: wallet.balance,
      walletInitial: wallet.initial,
      walletLocked: wallet.locked,
      positions: closed.map(p => ({
        pnlPercent: p.pnl_percent || 0,
        symbol: p.symbol || '',
      })),
      strategy: 'sniper',
    };
  } finally {
    db.close();
  }
}

const SPARK_CHARS = '\u2581\u2582\u2583\u2584\u2585\u2586\u2587\u2588';

function buildSparkline(series) {
  if (!Array.isArray(series) || series.length < 2) return '';
  const step = Math.max(1, Math.ceil(series.length / 24));
  const pts = [];
  for (let i = 0; i < series.length; i += step) pts.push(series[i].sol);
  const last = series[series.length - 1].sol;
  if (pts[pts.length - 1] !== last) pts.push(last);
  let min = Math.min(...pts);
  let max = Math.max(...pts);
  if (min === max) { min -= 1; max += 1; }
  if (min > 0) min = 0;
  if (max < 0) max = 0;
  const range = max - min || 1;
  return pts
    .map((v) => SPARK_CHARS[Math.min(7, Math.max(0, Math.floor(((v - min) / range) * 8)))])
    .join('');
}

export function buildReportCaption(report) {
  const spark = buildSparkline(report.pnlTrend);
  const delta24h = report.pnlTrend?.length >= 2 ? report.pnlTrend[report.pnlTrend.length - 1].sol - report.pnlTrend[0].sol : 0;
  const walletLine = (report.tradingMode && report.tradingMode !== 'dry_run')
    ? `💰 Live Wallet: ${report.liveWalletBalance != null ? report.liveWalletBalance.toFixed(4) : 'N/A'} SOL`
    : `💼 Virtual Wallet: ${report.walletInitial?.toFixed(4) ?? '1.0000'} SOL → ${report.walletBalance?.toFixed(4) ?? '0.0000'} SOL (pnl ${report.allTimePnL >= 0 ? '+' : ''}${report.allTimePnL.toFixed(4)} SOL)${report.walletLocked ? ` · locked ${report.walletLocked.toFixed(4)} SOL` : ''}${report.allTimeOpen ? ` · ${report.allTimeOpen} open` : ''}`;
  return [
    `\u{1F4CA} <b>Daily Report</b>`,
    '',
    `Trades: ${report.totalTrades} (${report.wins}W / ${report.losses}L) \u00B7 WR: ${report.winRate.toFixed(1)}%`,
    `PnL: ${report.pnlSol >= 0 ? '+' : ''}${report.pnlSol.toFixed(4)} SOL (avg ${report.pnlPercent >= 0 ? '+' : ''}${report.pnlPercent.toFixed(2)}%)`,
    report.bestTrade ? `Best: ${report.bestTrade.symbol} ${report.bestTrade.pnlPercent >= 0 ? '+' : ''}${report.bestTrade.pnlPercent.toFixed(2)}%` : '',
    report.worstTrade ? `Worst: ${report.worstTrade.symbol} ${report.worstTrade.pnlPercent >= 0 ? '+' : ''}${report.worstTrade.pnlPercent.toFixed(2)}%` : '',
    '',
    report.bestTrade && report.worstTrade ? `RR: \u22481:${report.riskReward.toFixed(2)}` : '',
    '',
    `All-time: ${report.allTimePnL >= 0 ? '+' : ''}${report.allTimePnL.toFixed(4)} SOL (${report.allTimeTrades} total, ${report.allTimeOpen} open, ${report.allTimeClosed} closed, ${report.allTimeWins}W/${report.allTimeLosses}L)`,
    walletLine,
    spark ? `24h trend: ${spark} (${delta24h >= 0 ? '+' : ''}${delta24h.toFixed(4)} SOL)` : '',
  ].filter(Boolean).join('\n');
}

export async function sendDailyReport(chatId = TELEGRAM_CHAT_ID) {
  let tmpPath = '';
  try {
    const report = await buildDailyReport();
    const buffer = await generateDailyCard(report);
    tmpPath = `/tmp/charon_daily_${new Date().toISOString().slice(0, 10)}.png`;
    writeFileSync(tmpPath, buffer);

    await bot.sendPhoto(chatId, tmpPath, {
      caption: buildReportCaption(report),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(TELEGRAM_TOPIC_ID ? { message_thread_id: Number(TELEGRAM_TOPIC_ID) } : {}),
    });
    console.log('[dailyReport] sent successfully');
  } catch (err) {
    console.error('[dailyReport] failed:', err.message);
    // fallback text
    const report = await buildDailyReport().catch(() => ({ totalTrades: 0, pnlSol: 0, allTimePnL: 0, allTimeTrades: 0, allTimeOpen: 0, allTimeClosed: 0, allTimeWins: 0, allTimeLosses: 0, tradingMode: 'dry_run', liveWalletBalance: null, walletBalance: 0, walletInitial: 0, walletLocked: 0 }));
    const fallbackWalletLine = (report.tradingMode && report.tradingMode !== 'dry_run')
      ? `Live Wallet: ${report.liveWalletBalance != null ? report.liveWalletBalance.toFixed(4) : 'N/A'} SOL`
      : `Virtual Wallet: ${report.walletInitial.toFixed(4)} → ${report.walletBalance.toFixed(4)} SOL (pnl ${report.allTimePnL >= 0 ? '+' : ''}${report.allTimePnL.toFixed(4)} SOL)`;
    const fallbackText = [
      `\u{1F4CA} <b>Daily Report (text fallback)</b>`,
      '',
      `Today: ${report.totalTrades} trades | PnL: ${report.pnlSol >= 0 ? '+' : ''}${report.pnlSol.toFixed(4)} SOL`,
      `All-time: ${report.allTimePnL >= 0 ? '+' : ''}${report.allTimePnL.toFixed(4)} SOL (${report.allTimeTrades} total, ${report.allTimeOpen} open, ${report.allTimeClosed} closed)`,
      fallbackWalletLine,
    ].filter(Boolean).join('\n');
    try {
      await bot.sendMessage(chatId, fallbackText, {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(TELEGRAM_TOPIC_ID ? { message_thread_id: Number(TELEGRAM_TOPIC_ID) } : {}),
      });
    } catch { /* give up */ }
  } finally {
    if (tmpPath) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }
}
