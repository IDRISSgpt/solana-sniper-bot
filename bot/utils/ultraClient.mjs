// File: bot/utils/ultraClient.mjs
// Ultra client — Jupiter Ultra Beta order+execute pipeline (Pro-tier ready)
// 2025-10 PATCH: safe compute/tip inject + jupBase header integration + null-safe fallback
// 2025-10-28 PATCH: guard undefined vtx/toBase58, log malformed Ultra order, graceful ULTRA_BAD_TX fallback.
// 2025-10-28 HOTFIX: prevent undefined signedBase64 from hitting /v1/execute (ULTRA_SIGN_MISSING guard)

import './env.mjs';
import { buildJupHeaders } from './env.mjs';

import fs from 'fs';
import path from 'path';
import {
  VersionedTransaction,
  TransactionMessage,
  ComputeBudgetProgram,
  SystemProgram,
  PublicKey
} from '@solana/web3.js';
import { jFetch } from './http.mjs';
import { log } from './logger.mjs';
import { getKeypair } from './wallet.mjs';
import {
  report429,
  report429Host,
  withJupQuotaForMint,
  jup429Hook,
} from './rateLimiters.mjs';
import { mapOnlyDexes as mapOnlyDexesV6 } from './jupClient.mjs';

let broadcastRawTransaction = null;
let confirmSignatureHedge = null;
try {
  const m = await import('./rpcRouter.mjs');
  broadcastRawTransaction = m.broadcastRawTransaction;
  confirmSignatureHedge = m.confirmSignatureHedge;
} catch {}

let recordBuy = null;
try { ({ recordBuy } = await import('./pnlTracker.mjs')); } catch {}

const ULTRA_ENABLED = String(process.env.ULTRA_ENABLED ?? 'false') === 'true';
const NO_JUPITER = String(process.env.NO_JUPITER ?? 'false').toLowerCase() === 'true';

const BASE = (process.env.ULTRA_BASE_URL || 'https://api.jup.ag/ultra').replace(/\/+$/, '');
const LITE = (process.env.ULTRA_LITE_BASE_URL || 'https://lite-api.jup.ag/ultra').replace(/\/+$/, '');

const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS ?? 8000);
const HTTP_RETRIES = Math.max(0, Number(process.env.HTTP_RETRIES ?? 0));
const SELF_BROADCAST = String(process.env.ULTRA_SELF_BROADCAST_ON_FAIL ?? 'false') === 'true';
const WSOL = 'So11111111111111111111111111111111111111112';

function toParams(obj) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined || v === null || v === '') continue;
    p.set(k, String(v));
  }
  return p.toString();
}

async function parseJson(res) {
  const txt = await res.text().catch(() => '');
  let json = null;
  try { json = txt ? JSON.parse(txt) : null; } catch {}
  return { json, txt };
}

/* --------------------------- Buy persistence --------------------------- */
async function persistUltraBuy({ mint, amountSol, signature, venue = 'Ultra', extras = {} }) {
  if (!recordBuy) {
    try {
      const lm = await import('../trading/ledger.mjs').catch(() => null);
      if (lm?.recordBuy) recordBuy = lm.recordBuy;
    } catch {}
  }

  if (typeof recordBuy === 'function') {
    try {
      await recordBuy({
        mint,
        costSol: Number(amountSol),
        amountSol: Number(amountSol),
        txid: signature,
        venue,
        timestamp: Date.now(),
        ...extras,
      });
      return;
    } catch (e) {
      log(`[ultraClient] recordBuy failed: ${e.message}`, 'ULTRA');
    }
  }

  try {
    const dataDir = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
    const file = path.join(dataDir, 'holdings.json');
    fs.mkdirSync(dataDir, { recursive: true });

    let holdings = [];
    try { holdings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    if (!Array.isArray(holdings)) holdings = [];

    holdings.push({
      mint,
      amountSol: Number(amountSol),
      txid: signature,
      venue,
      ts: Date.now(),
    });

    fs.writeFileSync(file, JSON.stringify(holdings, null, 2));
  } catch (e) {
    console.error('[ultraClient] persist fallback failed:', e.message);
  }
}

/* --------------------------- Core HTTP helpers -------------------------- */
function throwIfJupDisabledStatus(res, txt) {
  if (!res) return;
  if (res.status === 451 || res.status === 204)
    throw new Error('JUP_DISABLED');
}

/* --------------------------- Ultra Order --------------------------- */
async function ultraOrder(q) {
  const params = toParams(q);
  const url = `${BASE}/v1/order?${params}`;
  const headers = buildJupHeaders();

  try {
    const res = await withJupQuotaForMint(String(q?.inputMint || ''), () =>
      jFetch(url, {
        headers,
        timeoutMs: Math.max(HTTP_TIMEOUT_MS, 8000),
        retries: Math.max(1, HTTP_RETRIES),
        on429: jup429Hook,
        domain: 'JUPITER',
        tag: 'ULTRA_ORDER',
      })
    );

    const txt = await res.clone().text().catch(() => '');
    throwIfJupDisabledStatus(res, txt);

    if (!res.ok) {
      if (res.status === 429) report429Host('api.jup.ag', 15000);
      if (res.status === 400 || res.status === 404) {
        if (/NO_ROUTES_FOUND|Could not find any route|no[_ ]route/i.test(txt))
          throw new Error('ULTRA_NO_ROUTE');
      }
      throw new Error(`ULTRA_ORDER_HTTP_${res.status}:${txt.slice(0, 180)}`);
    }

    const { json } = await parseJson(res);
    if (!json?.transaction) {
      const dataDir = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.appendFileSync(path.join(dataDir, 'ultra.log'),
        `[${new Date().toISOString()}] ❌ ultraOrder missing transaction: ${JSON.stringify(json)}\n`);
      throw new Error('ULTRA_ORDER_NO_TX');
    }
    return json;
  } catch (e) {
    const msg = String(e?.message || e);
    if (/429|timeout|ENOTFOUND|network/i.test(msg)) report429Host('api.jup.ag', 15000);
    throw e;
  }
}

/* --------------------------- Ultra Execute --------------------------- */
async function ultraExecute({ signedBase64, requestId }) {
  const url = `${BASE}/v1/execute`;
  const headers = buildJupHeaders();

  const res = await jFetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ signedTransaction: signedBase64, requestId }),
    timeoutMs: Math.max(HTTP_TIMEOUT_MS, 10000),
    retries: Math.max(1, HTTP_RETRIES),
    on429: jup429Hook,
    domain: 'JUPITER',
    tag: 'ULTRA_EXECUTE',
  });

  const txt = await res.clone().text().catch(() => '');
  throwIfJupDisabledStatus(res, txt);

  if (!res.ok) {
    if (res.status === 429) report429Host('api.jup.ag', 15000);
    const dataDir = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.appendFileSync(path.join(dataDir, 'ultra.log'),
      `[${new Date().toISOString()}] ❌ ultraExecute ${res.status}: ${txt.slice(0, 300)}\n`);
    throw new Error(`ULTRA_EXECUTE_HTTP_${res.status}:${txt.slice(0, 180)}`);
  }

  const { json } = await parseJson(res);
  return json || {};
}

/* --------------------------- Main Ultra Swap --------------------------- */
export async function ultraSwap({
  inputMint,
  outputMint,
  amount,
  taker,
  onlyDexes,
  maxAccounts = 64,
  dynamicSlippageBps,
  priorityFeeLamports,
  asLegacy,
}) {
  if (!ULTRA_ENABLED) return { ok: false, error: 'ULTRA_DISABLED', venue: 'Ultra' };
  if (NO_JUPITER) return { ok: false, error: 'JUP_DISABLED', venue: 'Ultra' };

  try {
    const keypair = getKeypair();
    const takerPk = taker || String(keypair.publicKey);
    const onlyDexesCanon = onlyDexes ? mapOnlyDexesV6(onlyDexes) : '';

    const order = await ultraOrder({
      inputMint,
      outputMint,
      amount,
      taker: takerPk,
      onlyDexes: onlyDexesCanon || undefined,
      maxAccounts,
      dynamicSlippageBps,
      priorityFeeLamports,
      asLegacy,
    });

    if (!order?.transaction) {
      log('[ultraClient] ❌ order.transaction missing', 'ULTRA');
      return { ok: false, error: 'ULTRA_BAD_TX', venue: 'Ultra' };
    }

    let vtx = null;
    try {
      vtx = VersionedTransaction.deserialize(Buffer.from(order.transaction, 'base64'));
    } catch (dErr) {
      log(`[ultraClient] ❌ deserialize failed: ${dErr.message}`, 'ULTRA');
      return { ok: false, error: 'ULTRA_BAD_TX', venue: 'Ultra' };
    }

    // --- Safe compute/tip injection ---
    try {
      const payerPubkey = keypair?.publicKey instanceof PublicKey ? keypair.publicKey : null;
      const computeUnitPrice = Number(priorityFeeLamports ?? process.env.PRIORITY_FEE_LAMPORTS ?? 1000);
      const tipLamports = Number(process.env.SENDER_TIP_LAMPORTS ?? 5000);

      if (payerPubkey && vtx?.message) {
        const oldMsg = vtx.message;
        if (!oldMsg?.recentBlockhash) throw new Error('missing blockhash');
        const computeIx = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: computeUnitPrice });
        const tipIx =
          tipLamports > 0
            ? SystemProgram.transfer({
                fromPubkey: payerPubkey,
                toPubkey: payerPubkey,
                lamports: tipLamports,
              })
            : null;

        const newMsg = new TransactionMessage({
          payerKey: payerPubkey,
          recentBlockhash: oldMsg.recentBlockhash,
          instructions: tipIx
            ? [computeIx, tipIx, ...oldMsg.compiledInstructions]
            : [computeIx, ...oldMsg.compiledInstructions],
        }).compileToV0Message();

        vtx = new VersionedTransaction(newMsg);
        try { vtx.sign([keypair]); } catch {}
        log(`[ultraClient] 🧩 added computeUnitPrice=${computeUnitPrice} + tip=${tipLamports}`, 'ULTRA');
      } else {
        log(`[ultraClient] ⚠️ skipping compute/tip inject: invalid payerPubkey`, 'ULTRA');
        try { vtx?.sign?.([keypair]); } catch {}
      }
    } catch (e) {
      log(`[ultraClient] ⚠️ compute/tip inject failed safely: ${e.message}`, 'ULTRA');
      try { vtx?.sign?.([keypair]); } catch {}
    }

    if (!vtx) {
      log('[ultraClient] ❌ vtx undefined before serialize', 'ULTRA');
      return { ok: false, error: 'ULTRA_BAD_TX', venue: 'Ultra' };
    }

    let signedBase64 = null;
    try {
      signedBase64 = Buffer.from(vtx.serialize()).toString('base64');
    } catch (e) {
      log(`[ultraClient] ❌ serialize failed: ${e.message}`, 'ULTRA');
      return { ok: false, error: 'ULTRA_BAD_TX', venue: 'Ultra' };
    }

    // 🔒 HOTFIX guard — stop if signedBase64 missing
    if (!signedBase64) {
      log('[ultraClient] ❌ signedBase64 undefined before execute — aborting Ultra send', 'ULTRA');
      return { ok: false, error: 'ULTRA_SIGN_MISSING', venue: 'Ultra' };
    }

    let exec = null;
    let txid = null;

    try {
      exec = await ultraExecute({ signedBase64, requestId: order.requestId });
      txid = exec.txid || exec.signature || exec.id || null;
    } catch (e) {
      const msg = String(e?.message || e);
      if (/JUP_DISABLED/.test(msg)) return { ok: false, error: 'JUP_DISABLED', venue: 'Ultra' };

      if (SELF_BROADCAST && broadcastRawTransaction && confirmSignatureHedge && signedBase64) {
        try {
          const vtx2 = VersionedTransaction.deserialize(Buffer.from(signedBase64, 'base64'));
          const sig = await broadcastRawTransaction(vtx2, {
            commitment: 'confirmed',
            skipPreflight: false,
            maxRetries: 3,
            fanout: Number(process.env.RPC_BROADCAST_FANOUT ?? 2),
          });
          await confirmSignatureHedge(sig, 'confirmed');
          txid = sig;
          exec = { txid: sig, salvaged: true };
        } catch (bErr) {
          log(`[ultraClient] self-broadcast failed: ${bErr.message}`, 'ULTRA');
          throw e;
        }
      } else {
        log(`[ultraClient] ⚠️ ultraExecute failed: ${msg}`, 'ULTRA');
        throw e;
      }
    }

    if (!txid) {
      log(`[ultraClient] execute returned no txid: ${JSON.stringify(exec || {})}`, 'ULTRA');
      return { ok: false, error: 'ULTRA_NO_TXID', venue: 'Ultra' };
    }

    const isBuy = String(inputMint).toLowerCase() === WSOL.toLowerCase();
    if (isBuy) {
      const lamports = Number(amount ?? 0);
      const costSol = lamports / 1e9;
      await persistUltraBuy({
        mint: outputMint,
        amountSol: costSol,
        signature: txid,
        extras: exec?.details || {},
      });
    }

    log(`[ultraClient] ✅ swap ok txid=${txid} requestId=${order.requestId}`, 'ULTRA');
    return { ok: true, txid, requestId: order.requestId, venue: 'Ultra', details: exec };
  } catch (e) {
    const msg = String(e?.message || e);
    if (/JUP_DISABLED/.test(msg)) return { ok: false, error: 'JUP_DISABLED', venue: 'Ultra' };
    if (/ULTRA_NO_ROUTE|NO_ROUTES_FOUND|no[_ ]route/i.test(msg))
      return { ok: false, error: 'ULTRA_NO_ROUTE', venue: 'Ultra' };
    report429(15000);
    log(`[ultraClient] swap failed: ${msg}`, 'ULTRA');
    return { ok: false, error: msg, venue: 'Ultra' };
  }
}

/* --------------------------- Ultra Sell (stub) --------------------------- */
export async function ultraSellToken({ inputMint, outputMint = WSOL, amount }) {
  log(`[ultraClient] 🚨 ultraSellToken called with ${amount} ${inputMint}→${outputMint}`, 'ULTRA');
  const DRY_RUN = String(process.env.DRY_RUN ?? '').toLowerCase();
  if (DRY_RUN === '1' || DRY_RUN === 'true') {
    log(`[ultraClient] ✅ DRY_RUN active — skipping real Ultra sell`, 'ULTRA');
    return { ok: true, txid: 'DRY_RUN_ULTRA_SELL', venue: 'Ultra', details: { mocked: true } };
  }
  throw new Error('ultraSellToken real implementation not yet added');
}

/* --------------------------- Ultra Lite Ping --------------------------- */
export async function ultraLitePing() {
  try {
    const res = await jFetch(`${LITE}/health`, {
      headers: buildJupHeaders(),
      timeoutMs: 4000,
      retries: 0,
      domain: 'JUPITER',
      tag: 'ULTRA_HEALTH',
    });
    const { json } = await parseJson(res);
    return { ok: res.ok === true, res: json };
  } catch (e) {
    report429Host('lite-api.jup.ag', 6000);
    return { ok: false, error: String(e?.message || e) };
  }
}

export default { ultraOrder, ultraExecute, ultraSwap, ultraLitePing };
