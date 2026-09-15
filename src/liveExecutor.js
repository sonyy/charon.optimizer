import axios from 'axios';
import bs58 from 'bs58';
import http from 'node:http';
import https from 'node:https';
import { Connection, Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import { db } from './db/connection.js';
import {
  JUPITER_API_KEY,
  JUPITER_EXEC_MODE,
  JUPITER_ORDER_TIMEOUT_MS,
  JUPITER_PREWARM,
  JUPITER_SLIPPAGE_BPS,
  JUPITER_SWAP_BASE_URL,
  JSON_HEADERS,
  SOLANA_PRIVATE_KEY,
  SOLANA_RPC_URL,
  SOLANA_SEND_MAX_RETRIES,
  SOLANA_TX_MAX_RESENDS,
  SOLANA_TX_RESEND_INTERVAL_MS,
  SOLANA_TX_WATCH_TIMEOUT_MS,
  SOLANA_WS_URL,
  WSOL_MINT,
} from './config.js';

let liveWallet = null;
let solanaConnection = null;
let jupiterBase = '';
let latestBlockhash = null;

// ── Keep-alive HTTP layer ────────────────────────────────────────────────────
// Persistent sockets kill the per-call TCP+TLS handshake (~100-300ms/request).
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32, scheduling: 'lifo' });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32, scheduling: 'lifo' });

const jupHttp = axios.create({
  timeout: JUPITER_ORDER_TIMEOUT_MS,
  httpAgent,
  httpsAgent,
  headers: { ...JSON_HEADERS, 'x-api-key': JUPITER_API_KEY },
});
const rpcHttp = axios.create({
  timeout: 10_000,
  httpAgent,
  httpsAgent,
  headers: { ...JSON_HEADERS, 'content-type': 'application/json' },
});

function parseKeypair(secret) {
  const value = String(secret || '').trim();
  if (!value) return null;
  if (value.startsWith('[')) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(value)));
  return Keypair.fromSecretKey(bs58.decode(value));
}

export function initLiveExecution() {
  if (!SOLANA_PRIVATE_KEY) return;
  try {
    liveWallet = parseKeypair(SOLANA_PRIVATE_KEY);
    jupiterBase = JUPITER_SWAP_BASE_URL.replace(/\/$/, '');
    solanaConnection = new Connection(SOLANA_RPC_URL, {
      commitment: 'confirmed',
      wsEndpoint: SOLANA_WS_URL || undefined,
    });
    console.log(`[live] wallet loaded ${liveWallet.publicKey.toBase58()} (exec=${JUPITER_EXEC_MODE})`);
    if (JUPITER_PREWARM) startPrewarm();
  } catch (err) {
    liveWallet = null;
    solanaConnection = null;
    console.log(`[live] wallet load failed: ${err.message}`);
  }
}

// Warm sockets at boot and keep them hot. The RPC heartbeat doubles as a
// blockhash cache; the Jupiter heartbeat keeps api.jup.ag sockets from
// going stale so the first order of the day skips the TLS handshake.
let prewarmStarted = false;
function startPrewarm() {
  if (prewarmStarted) return;
  prewarmStarted = true;
  const rpcBeat = async () => {
    const res = await rpcHttp.post(SOLANA_RPC_URL, {
      jsonrpc: '2.0', id: 'charon-warm', method: 'getLatestBlockhash',
      params: [{ commitment: 'confirmed' }],
    });
    if (res.data?.result?.value?.blockhash) latestBlockhash = res.data.result.value;
  };
  const jupBeat = () => jupHttp.get('https://api.jup.ag/price/v3?ids=So11111111111111111111111111111111111111112').catch(() => {});
  rpcBeat().catch(() => {});
  jupBeat();
  setInterval(() => rpcBeat().catch(() => {}), 15_000);
  setInterval(() => jupBeat(), 25_000);
}

export function liveWalletPubkey() {
  return liveWallet?.publicKey?.toBase58() || null;
}

export async function fetchLiveTokenBalance(mint) {
  if (!liveWallet || !solanaConnection) return null;
  try {
    const accounts = await solanaConnection.getParsedTokenAccountsByOwner(
      liveWallet.publicKey,
      { mint: new PublicKey(mint) },
      'confirmed',
    );
    return accounts.value[0]?.account?.data?.parsed?.info?.tokenAmount?.amount || null;
  } catch (err) {
    console.log(`[live] token balance ${mint.slice(0, 8)}... ${err.message}`);
    return null;
  }
}

export function requireLiveExecution() {
  if (!liveWallet || !solanaConnection) throw new Error('SOLANA_PRIVATE_KEY is required for live execution.');
  if (!JUPITER_API_KEY) throw new Error('JUPITER_API_KEY is required for live execution.');
}

export async function liveWalletBalanceLamports() {
  requireLiveExecution();
  return solanaConnection.getBalance(liveWallet.publicKey, 'confirmed');
}

// ── Jupiter order (routing stays 100% Jupiter) ───────────────────────────────

async function jupiterOrder({ inputMint, outputMint, amount }) {
  requireLiveExecution();
  const url = new URL(`${jupiterBase}/order`);
  url.searchParams.set('inputMint', inputMint);
  url.searchParams.set('outputMint', outputMint);
  url.searchParams.set('amount', String(amount));
  url.searchParams.set('taker', liveWallet.publicKey.toBase58());
  url.searchParams.set('slippageBps', String(JUPITER_SLIPPAGE_BPS));
  const res = await jupHttp.get(url.toString());
  const order = res.data;
  if (order.errorCode || order.error) {
    throw new Error(`Jupiter order failed: ${order.errorMessage || order.error || order.errorCode}`);
  }
  return order;
}

function orderTransactionBase64(order) {
  return order?.transaction || order?.swapTransaction || null;
}

function signOrderTransaction(transactionBase64) {
  const tx = VersionedTransaction.deserialize(Buffer.from(transactionBase64, 'base64'));
  tx.sign([liveWallet]);
  return { tx, serialized: Buffer.from(tx.serialize()).toString('base64') };
}

// Legacy managed submission — Jupiter submits AND blocks until cluster
// confirmation before responding (~0.5-5s). Slow but survives local RPC
// outages, so it stays as the fallback path.
async function jupiterExecute(order, signedTransaction) {
  requireLiveExecution();
  const body = { signedTransaction, requestId: order.requestId };
  const res = await axios.post(`${jupiterBase}/execute`, body, {
    timeout: 30_000,
    headers: { ...JSON_HEADERS, 'content-type': 'application/json', 'x-api-key': JUPITER_API_KEY },
  });
  return res.data;
}

// ── Custom broadcast layer: direct RPC submit, no confirmation wait ──────────

// Raw sendTransaction over our own keep-alive socket. skipPreflight skips the
// simulation round trip — the tx is forwarded to the leader immediately.
async function rpcSendRawTransaction(serializedBase64) {
  const res = await rpcHttp.post(SOLANA_RPC_URL, {
    jsonrpc: '2.0',
    id: 'charon-send',
    method: 'sendTransaction',
    params: [
      serializedBase64,
      {
        encoding: 'base64',
        skipPreflight: true,
        maxRetries: SOLANA_SEND_MAX_RETRIES,
        preflightCommitment: 'processed',
      },
    ],
  });
  if (res.data?.error) {
    throw new Error(res.data.error?.message || JSON.stringify(res.data.error));
  }
  const signature = res.data?.result;
  if (!signature) throw new Error('RPC sendTransaction returned no signature');
  return signature;
}

// Post-broadcast outcome tracking. Resending the SAME signed bytes is
// idempotent on-chain (identical signature can only land once), so periodic
// re-submission improves landing odds without double-spend risk.
const pendingOutcomes = new Map(); // signature -> binding registered after position creation
const settledSwaps = new Map();    // signature -> settled outcome awaiting late binding

function swapKind(inputMint) {
  return inputMint === WSOL_MINT ? 'buy' : 'sell';
}

export function bindSwapPosition(signature, binding) {
  if (!signature) return;
  const settled = settledSwaps.get(signature);
  if (settled) {
    settledSwaps.delete(signature);
    handleSettledSwap(signature, settled, binding);
    return;
  }
  pendingOutcomes.set(signature, binding);
}

async function pollSignatureStatus(signature) {
  const res = await solanaConnection.getSignatureStatuses([signature], { searchHistory: true });
  return res?.value?.[0] || null;
}

function watchSwap(signature, serializedBase64, meta) {
  void (async () => {
    const startedAtMs = Date.now();
    let resends = 0;
    let seenPending = false;
    for (;;) {
      try {
        const status = await pollSignatureStatus(signature);
        if (!status) {
          seenPending = false;
        } else if (status.err) {
          settleSwap(signature, { ok: false, err: status.err }, meta);
          return;
        } else if (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized') {
          console.log(`[live] ${meta.kind} confirmed in ${Date.now() - startedAtMs}ms (slot ${status.slot}) sig ${signature.slice(0, 16)}...`);
          settleSwap(signature, { ok: true, slot: status.slot }, meta);
          return;
        } else {
          seenPending = true;
        }
      } catch (err) {
        console.log(`[live] status poll failed for ${signature.slice(0, 16)}... ${err.message}`);
      }

      const elapsed = Date.now() - startedAtMs;
      if (elapsed >= SOLANA_TX_WATCH_TIMEOUT_MS) {
        console.log(`[live] ⚠️ ${meta.kind} NOT confirmed after ${elapsed}ms sig ${signature.slice(0, 16)}... (dropped or expired blockhash)`);
        settleSwap(signature, { ok: false, err: 'timeout' }, meta);
        return;
      }
      if (!seenPending && elapsed >= SOLANA_TX_RESEND_INTERVAL_MS && resends < SOLANA_TX_MAX_RESENDS) {
        resends += 1;
        seenPending = true;
        try {
          await rpcSendRawTransaction(serializedBase64);
          console.log(`[live] resent ${meta.kind} attempt ${resends}/${SOLANA_TX_MAX_RESENDS} sig ${signature.slice(0, 16)}...`);
        } catch (err) {
          console.log(`[live] resend failed for ${signature.slice(0, 16)}... ${err.message}`);
        }
      }
      await new Promise((r) => setTimeout(r, 3_000));
    }
  })();
}

function settleSwap(signature, settled, meta) {
  void meta;
  const binding = pendingOutcomes.get(signature);
  pendingOutcomes.delete(signature);
  if (binding) {
    handleSettledSwap(signature, settled, binding);
    return;
  }
  // Position row not created yet — hold outcome until bindSwapPosition arrives.
  settledSwaps.set(signature, settled);
  setTimeout(() => settledSwaps.delete(signature), 10 * 60_000);
}

async function handleSettledSwap(signature, settled, binding) {
  try {
    if (settled.ok) {
      // Buys: log-only slippage audit. Never overwrite token_amount_raw here —
      // wallet-wide balance includes other positions in the same mint.
      if (binding.kind === 'buy' && binding.mint && binding.expectedAmount && binding.positionId) {
        const actual = await fetchLiveTokenBalance(binding.mint);
        const expected = Number(binding.expectedAmount);
        if (actual && expected > 0 && Math.abs(Number(actual) - expected) / expected > 0.01) {
          console.log(`[live] ⚠️ buy slippage pos #${binding.positionId} ${binding.mint.slice(0, 8)}...: expected ${binding.expectedAmount}, wallet total ${actual} (audit only)`);
        }
      }
      return;
    }
    // Broadcast was accepted earlier, but the tx failed on-chain or expired.
    console.log(`[live] ❌ ${binding.kind} FAILED (${JSON.stringify(settled.err)}) sig ${signature.slice(0, 16)}...`);
    if (binding.kind === 'sell' && binding.positionId) {
      if (binding.adjustRawOnFail) {
        const row = db.prepare('SELECT token_amount_raw FROM dry_run_positions WHERE id = ?').get(binding.positionId);
        const restored = String(Number(row?.token_amount_raw || 0) + Number(binding.adjustRawOnFail));
        db.prepare('UPDATE dry_run_positions SET token_amount_raw = ? WHERE id = ?').run(restored, binding.positionId);
        console.log(`[live] position #${binding.positionId} token_amount_raw restored to ${restored}`);
      }
      // Reopen the position so the monitor retries the exit next tick.
      db.prepare(`
        UPDATE dry_run_positions
        SET status = 'open', closed_at_ms = NULL, exit_reason = NULL
        WHERE id = ?
      `).run(binding.positionId);
      console.log(`[live] position #${binding.positionId} reopened for exit retry`);
    }
    notifySwapFailure(binding.kind, settled.err, signature).catch(() => {});
  } catch (err) {
    console.log(`[live] settlement handler error for ${signature.slice(0, 16)}... ${err.message}`);
  }
}

async function notifySwapFailure(kind, err, signature) {
  console.log(`[live] 🚨 ALERT: ${kind} swap did not land — sig ${signature}, reason ${JSON.stringify(err)}`);
  const { sendTelegram } = await import('./telegram/send.js');
  await sendTelegram([
    '🚨 <b>Live swap landed failed</b>',
    '',
    `Kind: ${kind}`,
    `Signature: <code>${signature}</code>`,
    `Reason: <code>${String(JSON.stringify(err)).slice(0, 200)}</code>`,
    kind === 'sell' ? 'Position reopened — exit will be retried.' : 'Entry may be missing — check logs.',
  ].join('\n'));
}

// ── Public entry point ───────────────────────────────────────────────────────

export async function executeJupiterSwap({ inputMint, outputMint, amount, balanceCheck = null }) {
  requireLiveExecution();
  const startedAtMs = Date.now();

  // Order fetch runs concurrently with the caller's balance guard instead of
  // after it — one fewer sequential round trip in the hot path.
  const orderPromise = jupiterOrder({ inputMint, outputMint, amount });
  const balancePromise = balanceCheck ? Promise.resolve(balanceCheck).catch(() => null) : Promise.resolve(null);

  const order = await orderPromise;
  const transactionBase64 = orderTransactionBase64(order);
  if (!transactionBase64) throw new Error('Jupiter order did not include a transaction.');
  const { tx, serialized } = signOrderTransaction(transactionBase64);

  // Gate on funds only after signing — cheapest possible abort point that
  // still guarantees we never broadcast an unfunded tx.
  const balance = await balancePromise;
  if (balanceCheck && balance != null) {
    const reserve = Number(process.env.LIVE_MIN_SOL_RESERVE || 0) * 1_000_000_000;
    if (balance < Number(amount) + reserve) {
      throw new Error(`Insufficient SOL balance (${balance} < ${Number(amount) + reserve})`);
    }
  }

  const expectedSignature = bs58.encode(tx.signatures[0]);

  if (JUPITER_EXEC_MODE === 'managed') {
    const executed = await jupiterExecute(order, serialized);
    if (executed?.status && executed.status !== 'Success') {
      throw new Error(`Jupiter execute failed: ${executed.error || executed.code || executed.status}`);
    }
    const signature = executed?.signature || executed?.txid || executed?.transactionId || null;
    if (!signature) {
      throw new Error(`Jupiter execute returned no signature (status: ${executed?.status || 'unknown'})`);
    }
    return {
      order,
      executed,
      signature,
      mode: 'managed',
      inputAmount: String(amount),
      outputAmount: String(executed?.outputAmountResult || executed?.totalOutputAmount || order?.outAmount || ''),
    };
  }

  // Direct mode: broadcast ourselves and return right after acceptance.
  let signature = expectedSignature;
  let viaFallback = false;
  try {
    const rpcSig = await rpcSendRawTransaction(serialized);
    if (rpcSig && rpcSig !== expectedSignature) {
      console.log(`[live] RPC signature mismatch (got ${rpcSig.slice(0, 12)}..., keeping local ${expectedSignature.slice(0, 12)}...)`);
    }
  } catch (err) {
    // Local RPC unreachable — Jupiter managed execute still works end-to-end.
    console.log(`[live] direct send failed (${err.message}); falling back to Jupiter execute`);
    const executed = await jupiterExecute(order, serialized);
    if (executed?.status && executed.status !== 'Success') {
      throw new Error(`Jupiter execute failed: ${executed.error || executed.code || executed.status}`);
    }
    signature = executed?.signature || executed?.txid || executed?.transactionId || expectedSignature;
    viaFallback = true;
  }

  const kind = swapKind(inputMint);
  const broadcastMs = Date.now() - startedAtMs;
  console.log(`[live] ${kind} broadcast${viaFallback ? ' (fallback)' : ''} in ${broadcastMs}ms sig ${signature.slice(0, 16)}...`);

  if (!viaFallback) {
    watchSwap(signature, serialized, { kind });
  }

  return {
    order,
    executed: { status: viaFallback ? 'Success' : 'Sent', mode: viaFallback ? 'managed' : 'direct' },
    signature,
    mode: viaFallback ? 'managed' : 'direct',
    inputAmount: String(amount),
    expectedOutput: String(order?.outAmount || ''),
    outputAmount: String(order?.outAmount || ''),
  };
}
