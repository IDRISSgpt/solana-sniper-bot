// File: bot/utils/sendTx.mjs
// Unified sender: Jito-first → Helius Sender (/fast) → RPC fallback → Auto-retry (hybrid safe mode)
// FINAL PATCH (2025-11-04 + QuickNode priority fee integration v2):
// - Fixes "JITO_ENABLED is not defined" error via safe envBool guard.
// - Auto-enables skipPreflight for /fast endpoints.
// - Structured fallback: Jito → /fast → RPC → retry-once hybrid.
// - Adds safe confirmation via confirmSignatureHedge().
// - Maintains DRY_RUN, FORCE_REAL, telemetry, and logs all stages clearly.
// - Adds DRY_RUN telemetry counter + auto-decay / manual reset for sender cooldown.
// - Adds QuickNode qn_estimatePriorityFees integration (p95 default, p99 in ULTRA mode).
// - Passes priorityFee to Jito and uses it for Helius/RPC attachments.

import './env.mjs';
import {
  VersionedTransaction,
  SystemProgram,
  TransactionMessage,
  ComputeBudgetProgram,
  PublicKey,
} from '@solana/web3.js';
import * as rpc from './rpcRouter.mjs';
import { log } from './logger.mjs';

const envBool = (k, d = false) =>
  ['1', 'true', 'yes', 'on'].includes(String(process.env[k] ?? d).toLowerCase());
const envNum = (k, d) => (Number.isFinite(+process.env[k]) ? +process.env[k] : d);
const commitment = ['processed', 'confirmed', 'finalized'].includes(
  String(process.env.RPC_COMMITMENT).toLowerCase()
)
  ? process.env.RPC_COMMITMENT
  : 'confirmed';

function toVtx(x) {
  if (!x) throw new Error('sendTx: missing tx');
  if (x instanceof VersionedTransaction) return x;
  if (typeof x === 'string')
    return VersionedTransaction.deserialize(Buffer.from(x, 'base64'));
  throw new Error('sendTx: expected VersionedTransaction or base64');
}

/* --------------------------- Jito loader ---------------------------- */
let _jitoLoaded = false,
  _jitoOk = false,
  _sendVtxWithJito = null;
async function loadJito() {
  if (_jitoLoaded) return _jitoOk;
  _jitoLoaded = true;
  try {
    const m = await import('./jitoBroadcast.mjs');
    _sendVtxWithJito = m?.sendVtxWithJito;
    _jitoOk = typeof _sendVtxWithJito === 'function';
  } catch {
    _jitoOk = false;
  }
  return _jitoOk;
}

/* ----------------------- confirm hedge helper ----------------------- */
async function confirmIfRequested(sig, commitment, confirmAfter, timeoutMs) {
  if (!confirmAfter || !sig) return;
  try {
    if (typeof rpc.confirmSignatureHedge === 'function')
      await rpc.confirmSignatureHedge(sig, commitment, { timeoutMs }).catch(() => {});
    else {
      const c = rpc.getConnection?.(commitment);
      await c?.confirmTransaction?.(sig, commitment).catch(() => {});
    }
  } catch {}
}

/* --------------------------- Helius Sender -------------------------- */
let senderDisabledUntil = 0;

const HELIUS_TIP_ACCOUNTS = [
  '4ACfpUFoa5D9bFpdeu6DBt89gB6ENTeHBXCAi87NhDEE',
  'D2L6yPZF2FmmmTKPgzaMKhu6EvNZcTplv1Yhx8uvZe7NZ',
  '9bnz4RShgq1hAnLnZbP8kbgBg1kEmcJBYQq3gQbnmSta',
];

async function sendViaHeliusFast(vtx, priorityFee = null) {
  if (Date.now() < senderDisabledUntil) return null;
  if (!envBool('SENDER_ENABLED', true)) return null;

  let url = String(process.env.SENDER_URL || '').trim();

  // --- handle Helius vs QuickNode direct senders ---
  if (url.includes('quiknode.pro') || url.includes('quicknode')) {
    log(`[sendTx] 🌐 QuickNode direct RPC detected — skipping Helius /fast and using RPC send`, 'SENDER');
    return null;
  }

  if (!url.includes('helius-rpc.com')) return null;
  if (!/\/fast$/i.test(url)) url = 'https://sender.helius-rpc.com/fast';

  const tipLamports = envNum('SENDER_TIP_LAMPORTS', 5000);
  const tipAccount =
    process.env.SENDER_TIP_ACCOUNT ||
    HELIUS_TIP_ACCOUNTS[Math.floor(Math.random() * HELIUS_TIP_ACCOUNTS.length)];

  // --- safer compute + tip inject ---
  try {
    const payer = vtx?.message?.staticAccountKeys?.[0];
    if (!payer) {
      log(`[sendTx] ⚠️ Missing payer in tx → skipping compute/tip inject`, 'SENDER');
    } else {
      const computePrice = Number.isFinite(+priorityFee)
        ? +priorityFee
        : envNum('PRIORITY_FEE_LAMPORTS', 1000);
      const computeIx = ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: computePrice,
      });
      const tipIx = SystemProgram.transfer({
        fromPubkey: new PublicKey(payer),
        toPubkey: new PublicKey(tipAccount),
        lamports: tipLamports,
      });
      const msg = new TransactionMessage({
        payerKey: new PublicKey(payer),
        recentBlockhash: vtx.message.recentBlockhash,
        instructions: [computeIx, tipIx, ...vtx.message.compiledInstructions],
      }).compileToV0Message();
      vtx = new VersionedTransaction(msg);
      try { vtx.signatures = vtx.signatures || []; } catch {}
      log(`[sendTx] 🧩 Injected compute(${computePrice}) + tip ${tipLamports}→${tipAccount.slice(0, 6)}…`, 'SENDER');
    }
  } catch (e) {
    log(`[sendTx] ⚠️ tip inject failed: ${e.message}`, 'SENDER');
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        transaction: Buffer.from(vtx.serialize()).toString('base64'),
        skipPreflight: true,
      }),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const st = res.status;
      if (st === 500 && /Invalid/i.test(txt)) {
        log(`[sendTx] ⚠️ Helius /fast preflight not supported — skipping to RPC`, 'SENDER');
        return null;
      }
      if ([401, 403, 410].includes(st)) {
        log(`[sendTx] ⚠️ Sender ${st}, disabling 60s`, 'SENDER');
        senderDisabledUntil = Date.now() + 60_000;
      } else {
        log(`[sendTx] ⚠️ Sender HTTP ${st}: ${txt.slice(0, 120)}`, 'SENDER');
      }
      return null;
    }

    const j = await res.json().catch(() => ({}));
    const sig = j.signature || j.txid || j.tx_id;
    if (sig) {
      log(`[sendTx] ✅ Sent via Helius /fast | tip=${tipLamports} | txid=${sig}`);
      return sig;
    }

    log(`[sendTx] ⚠️ Sender OK but no signature (empty body)`, 'SENDER');
  } catch (e) {
    log(`[sendTx] ⚠️ Sender error: ${e.message}`, 'SENDER');
  }
  return null;
}

/* --------------------- QuickNode qn_estimatePriorityFees (v2) --------------------- */
async function getQuickNodePriorityFee() {
  const qnUrl = String(
    process.env.QUICKNODE_RPC_URL ||
      process.env.RPC_QUICKNODE_URL ||
      process.env.QUICKNODE_RPC ||
      ''
  ).trim();
  if (!qnUrl) {
    return envNum('CU_PRICE_MICROLAMPORTS', envNum('PRIORITY_FEE_LAMPORTS', 1000));
  }

  const body = {
    jsonrpc: '2.0',
    id: 1,
    method: 'qn_estimatePriorityFees',
    params: { last_n_blocks: 100, api_version: 2 },
  };

  try {
    const res = await fetch(qnUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      log(`[sendTx] ⚠️ QuickNode fee estimate HTTP ${res.status} → fallback to env CU`, 'QNFEE');
      return envNum('CU_PRICE_MICROLAMPORTS', envNum('PRIORITY_FEE_LAMPORTS', 1000));
    }

    const j = await res.json().catch(() => null);
    const r = j?.result?.per_compute_unit?.percentiles || {};
    const pct95 = r['95'] ?? r['90'] ?? j?.result?.per_compute_unit?.recommended ?? null;
    const pct99 = r['99'] ?? null;
    const useUltra = envBool('ULTRA_ENABLED', false) || envBool('ULTRA_MODE', false);
    const chosen = useUltra && Number.isFinite(+pct99)
      ? +pct99
      : Number.isFinite(+pct95)
      ? +pct95
      : j?.result?.per_compute_unit?.recommended ?? null;

    if (chosen) {
      log(
        `[sendTx] ⚙️ QN fee estimate (p95=${pct95}, p99=${pct99}, rec=${j?.result?.per_compute_unit?.recommended}) → using ${chosen} μLamports`,
        'QNFEE'
      );
      return chosen;
    }
  } catch (e) {
    log(
      `[sendTx] ⚠️ QuickNode qn_estimatePriorityFees failed: ${String(e?.message || e)} → using env CU`,
      'QNFEE'
    );
  }

  return envNum('CU_PRICE_MICROLAMPORTS', envNum('PRIORITY_FEE_LAMPORTS', 1000));
}

/* --------------------- helper: attach compute to Vtx --------------------- */
function attachComputeToVtx(originalVtx, microLamports) {
  try {
    if (!Number.isFinite(+microLamports)) return originalVtx;
    const payer = originalVtx?.message?.staticAccountKeys?.[0];
    if (!payer) return originalVtx;
    const computeIx = ComputeBudgetProgram.setComputeUnitPrice({
      microLamports: Math.max(1, Math.floor(+microLamports)),
    });
    const msg = new TransactionMessage({
      payerKey: new PublicKey(payer),
      recentBlockhash: originalVtx.message.recentBlockhash,
      instructions: [computeIx, ...originalVtx.message.compiledInstructions],
    }).compileToV0Message();
    const newVtx = new VersionedTransaction(msg);
    try { newVtx.signatures = originalVtx.signatures || []; } catch {}
    return newVtx;
  } catch (e) {
    log(`[sendTx] ⚠️ attachComputeToVtx failed: ${e?.message || e}`, 'QNFEE');
    return originalVtx;
  }
}

/* -------------------------- main send path -------------------------- */
async function sendWithJitoFallback(_c, vtxOrB64, opts = {}) {
  const DRY_RUN = envBool('DRY_RUN', false);
  const FORCE_REAL = envBool('FORCE_REAL', false);
  const JITO_ENABLED = envBool('JITO_ENABLED', false);
  const preferJito = opts.preferJito ?? envBool('JITO_FIRST', true);
  const vtx = toVtx(vtxOrB64);

  if (DRY_RUN && !FORCE_REAL) {
    log('[sendTx] 🧪 DRY_RUN active — skipping send.');
    sendWithJitoFallback.__dryCount = (sendWithJitoFallback.__dryCount || 0) + 1;
    if (typeof globalThis.emitDoctorTelemetry === 'function') {
      globalThis.emitDoctorTelemetry({
        type: 'sendTx_dryrun',
        count: sendWithJitoFallback.__dryCount,
        ts: Date.now(),
      });
    }
    return `DRYRUN_${Date.now().toString(36)}`;
  }

  const priorityFee = await getQuickNodePriorityFee().catch(() =>
    envNum('CU_PRICE_MICROLAMPORTS', envNum('PRIORITY_FEE_LAMPORTS', 1000))
  );

  async function sendRpc(vtxToSend, _skip = false) {
    const sig = await rpc.broadcastRawTransaction(vtxToSend, {
      commitment,
      skipPreflight: _skip,
      maxRetries: opts.maxRetries ?? 3,
      fanout: opts.broadcastFanout ?? 2,
    });
    await confirmIfRequested(sig, commitment, opts.confirmAfter, opts.confirmTimeoutMs ?? 12000);
    log(`[sendTx] ✅ Sent via RPC | skipPreflight=${_skip} | sig=${sig}`);
    return sig;
  }

  /* 1️⃣ Jito first */
  if (JITO_ENABLED && preferJito && (await loadJito()) && _sendVtxWithJito) {
    try {
      const r = await _sendVtxWithJito(vtx, { commitment, priorityFee });
      if (r?.sig) {
        log(`[sendTx] ✅ Sent via Jito | ${r.sig} | via=${r.via || 'jito'}`);
        await confirmIfRequested(r.sig, commitment, opts.confirmAfter, opts.confirmTimeoutMs ?? 12000);
        return r.sig;
      }
    } catch (e) {
      log(`[sendTx] ⚠️ Jito failed: ${e.message}`, 'SEND');
    }
  } else if (preferJito && !JITO_ENABLED) {
    log(`[sendTx] ⚠️ JITO_FIRST=true but JITO_ENABLED is false/undefined → skipping Jito safely`);
  }

  /* 2️⃣ Helius /fast */
  let heliusSig = null;
  try {
    heliusSig = await sendViaHeliusFast(vtx, priorityFee);
    if (heliusSig) return heliusSig;
  } catch (e) {
    log(`[sendTx] ⚠️ Helius /fast failed early: ${e.message}`);
  }

  /* 3️⃣ RPC fallback */
  try {
    const vtxForRpc = attachComputeToVtx(vtx, priorityFee);
    return await sendRpc(vtxForRpc, true);
  } catch (e1) {
    log(`[sendTx] ⚠️ RPC skipPreflight failed: ${String(e1.message || e1)} → retrying normal`);
    try {
      const vtxForRpc = attachComputeToVtx(vtx, priorityFee);
      return await sendRpc(vtxForRpc, false);
    } catch (e2) {
      log(`[sendTx] ⛔ RPC fallback failed: ${e2.message}`);
      await new Promise((r) => setTimeout(r, 5000));
      try {
        log(`[sendTx] 🔁 Retrying final RPC send after 5s…`);
        const vtxForRpc = attachComputeToVtx(vtx, priorityFee);
        return await sendRpc(vtxForRpc, false);
      } catch (e3) {
        log(`[sendTx] 💀 Final retry failed: ${e3.message}`);
        throw e3;
      }
    }
  }
}

/* --------------------- Cooldown decay + manual reset --------------------- */
setInterval(() => {
  if (senderDisabledUntil > 0 && Date.now() > senderDisabledUntil) {
    senderDisabledUntil = 0;
    log('[sendTx] 🧊 Helius sender re-enabled after cooldown.', 'SENDER');
  }
}, 30_000).unref();

export function resetSenderCooldown() {
  senderDisabledUntil = 0;
  log('[sendTx] 🧊 Helius sender cooldown manually reset.', 'SENDER');
}

/* ------------------------------------------------------------------------- */
export { sendWithJitoFallback };
export const sendTx = sendWithJitoFallback;
export default { sendWithJitoFallback, sendTx, resetSenderCooldown };
