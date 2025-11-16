// File: bot/utils/engineSubmitter.mjs
// Engine wrapper: prepend Jito tip, bundle → base64, submit, metrics, and return a signature.
// Designed to align with wallet.mjs which expects { signature } on success.

// Use the project-wide env loader (avoids double dotenv + respects PM2 DOTENV_CONFIG_PATH)
import './env.mjs';

import bs58 from 'bs58';
import {
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
} from '@solana/web3.js';

import { submitBundleRpc } from './engineClient.mjs';
import EngineMetrics from './engineMetrics.mjs';
import { getKeypair } from './wallet.mjs';
import { evaluateMint } from '../ai/bandit.mjs';
const METRICS = new EngineMetrics('engine-integration');

// Tip accounts (env-overrideable). If JITO_TIP_ACCOUNTS is set, it wins.
const FALLBACK_TIPS = [
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5',
  'HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY',
  'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh',
  'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
];

function parseTipAccounts(str) {
  const out = [];
  for (const s of String(str || '').split(/[,\s]+/).map(x => x.trim()).filter(Boolean)) {
    try { out.push(new PublicKey(s)); } catch {} // ignore bad env entries
  }
  return out;
}
const ENV_TIPS = parseTipAccounts(process.env.JITO_TIP_ACCOUNTS);
const TIP_ACCOUNTS = (ENV_TIPS.length ? ENV_TIPS : FALLBACK_TIPS.map(s => new PublicKey(s)));

const TIP_RANDOMIZE =
  String(process.env.JITO_TIP_RANDOMIZE ?? process.env.JITO_BUNDLE_TIP_RANDOMIZE ?? 'true').toLowerCase() === 'true';

const DEFAULT_TIP_LAMPORTS = Number(process.env.JITO_BUNDLE_TIP_LAMPORTS ?? 1_000_000);
const TIP_MAX_AI = Number(process.env.AI_GATE_MAX_TIP_LAMPORTS ?? process.env.JITO_GATE_MAX_TIP_LAMPORTS ?? 5_000_000);

const ENGINE_ENABLED = String(process.env.JITO_ENGINE_ENABLED ?? 'false') === 'true';
const BLOCKHASH_COMMIT = String(process.env.JITO_TIP_BLOCKHASH_COMMITMENT ??
                                process.env.RPC_COMMITMENT ??
                                process.env.COMMITMENT ??
                                'finalized');

// pick one tip account (random if enabled)
function pickTipAccount() {
  return TIP_RANDOMIZE
    ? TIP_ACCOUNTS[Math.floor(Math.random() * TIP_ACCOUNTS.length)]
    : TIP_ACCOUNTS[0];
}

/* -----------------------------------------------------------------------------
 * 🔔 Lightweight trade event emitter (non-breaking)
 * Emits best-effort notifications other modules can listen to:
 *   process.on('trade:buy_submitted', (ev) => { ... })
 * Safe no-op if nobody listens.
 * ---------------------------------------------------------------------------*/
function emitTradeEvent(type, payload) {
  try {
    process.emit?.(type, { type, ts: Date.now(), ...payload });
  } catch {} // never crash caller
}

/**
 * Ensure first tx is a tip transfer; serialize whole bundle to base64.
 * @param {import('@solana/web3.js').Connection} connection
 * @param {import('@solana/web3.js').Keypair} kp
 * @param {Uint8Array[]|Buffer[]} signedRawTxs
 * @param {number} tipLamports
 * @returns {Promise<{transactionsBase64:string[], tipPubkey:string}>}
 */
export async function ensureTipAndSerialize(connection, kp, signedRawTxs, tipLamports) {
  const tipAccount = pickTipAccount();
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash(BLOCKHASH_COMMIT);

  // Use a simple legacy Transaction for the tip (cheap + reliable write-lock)
  const tipTx = new Transaction({
    feePayer: kp.publicKey,
    blockhash,
    lastValidBlockHeight,
  }).add(
    SystemProgram.transfer({
      fromPubkey: kp.publicKey,
      toPubkey: tipAccount,
      lamports: Math.max(1, Number(tipLamports || DEFAULT_TIP_LAMPORTS) | 0),
    })
  );

  tipTx.sign(kp);
  const tipRaw = tipTx.serialize();

  const base64s = [
    Buffer.from(tipRaw).toString('base64'),
    ...signedRawTxs.map(b => Buffer.from(b).toString('base64')),
  ];

  return { transactionsBase64: base64s, tipPubkey: tipAccount.toBase58() };
}

/** Pull a signature from the first BUY tx passed in (tip is injected later). */
function signatureFromFirstBuyTx(signedRawTxs) {
  try {
    if (!Array.isArray(signedRawTxs) || signedRawTxs.length < 1) return null;
    const raw = signedRawTxs[0]; // first BUY (no tip included yet)
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const vtx = VersionedTransaction.deserialize(buf);
    const sig = vtx?.signatures?.[0];
    return sig ? bs58.encode(sig) : null;
  } catch {
    return null;
  }
}

/**
 * High-level: AI gate → prepend tip → bundle submit.
 * Returns { signature } on success (for wallet.mjs compatibility).
 *
 * @param {import('@solana/web3.js').Connection} connection
 * @param {Uint8Array[]|Buffer[]} signedRawTxs - already signed buy txs (no tip included)
 * @param {object} opts
 *   - mintId, expectedProfit, visibility, labels
 *   - tipLamports (optional override; AI gate may also provide one)
 *   - dryRun?: boolean
 */
export async function attemptBuyViaEngine(connection, signedRawTxs, opts = {}) {
  if (!ENGINE_ENABLED) {
    return { engineAttempted: false, reason: 'ENGINE_DISABLED' };
  }

  const kp = await getKeypair();

  // ===== AI Gate (merged into bandit.evaluateMint) =====
  let aiDecision = { allow: true, score: undefined, tipLamports: undefined };
  try {
    aiDecision = await evaluateMint({
      mintId: opts?.mintId,
      expectedProfit: opts?.expectedProfit ?? 0,
      visibility: opts?.visibility ?? 1,
      labels: opts?.labels ?? {},
    });
  } catch (err) {
    console.warn('[engineSubmitter] evaluateMint error:', err?.message || err);
  }


  if (aiDecision && aiDecision.allow === false) {
    METRICS.record({
      attempt: Date.now(),
      status: 'ai-deny',
      ok: false,
      body: null,
      error: 'AI_DENY',
      extra: { mint: opts.mintId, aiScore: aiDecision.score, tip: aiDecision.tipLamports ?? null },
    });
    return { engineAttempted: false, reason: 'AI_DENY', aiDecision };
  }

  // Tip selection precedence: caller override > AI > env default
  const rawTip = Number.isFinite(Number(opts.tipLamports)) ? Number(opts.tipLamports) : (aiDecision?.tipLamports ?? DEFAULT_TIP_LAMPORTS);
  const tipToUse = Math.min(Math.max(1, Number(rawTip) | 0), TIP_MAX_AI);

  // ===== Build bundle (prepend tip) =====
  const { transactionsBase64, tipPubkey } = await ensureTipAndSerialize(connection, kp, signedRawTxs, tipToUse);

  // Provide a deterministic signature for UX/logs: decode first BUY tx signature (not the tip)
  const buySig = signatureFromFirstBuyTx(signedRawTxs);

  // Dry-run mode: assemble only
  if (opts.dryRun) {
    METRICS.record({
      attempt: Date.now(),
      status: 'dry-run',
      ok: true,
      body: { count: transactionsBase64.length },
      error: null,
      extra: { mint: opts.mintId, aiScore: aiDecision?.score, tip: tipToUse, dryRun: true },
    });
    // Best-effort event for observers (e.g., dashboards/tests)
    emitTradeEvent('trade:buy_submitted', {
      dryRun: true,
      signature: buySig || null,
      mint: opts.mintId || null,
      tipLamports: tipToUse,
      engine: true,
    });
    return {
      engineAttempted: false,
      success: true,
      dryRun: true,
      signature: buySig || null,
      aiDecision,
      reason: 'DRY_RUN',
    };
  }

  // ===== Submit bundle =====
  const t0 = Date.now();
  const res = await submitBundleRpc(transactionsBase64, {
    encoding: 'base64',
    tip: { to: tipPubkey, lamports: tipToUse },
  }).catch(err => ({ ok: false, status: 'exception', error: err?.message || String(err) }));
  const t1 = Date.now();

  METRICS.record({
    attempt: Date.now(),
    status: res?.status ?? null,
    ok: Boolean(res?.ok),
    startMs: t0,
    endMs: t1,
    body: res?.body ?? null,
    error: res?.error ?? null,
    extra: { mint: opts.mintId, aiScore: aiDecision?.score, tip: tipToUse },
  });

  if (res?.ok) {
    const sig = res.signature || res.sig || res.txid || buySig || null;

    // Best-effort event for observers; harmless if nobody listens.
    emitTradeEvent('trade:buy_submitted', {
      dryRun: false,
      signature: sig,
      mint: opts.mintId || null,
      tipLamports: tipToUse,
      engine: true,
      latencyMs: t1 - t0,
    });

    // Optional callback for callers that want a hook without event listeners
    if (typeof opts._onSubmitSuccess === 'function') {
      try { opts._onSubmitSuccess({ signature: sig, mint: opts.mintId || null }); } catch {}
    }

    return {
      engineAttempted: true,
      success: true,
      engine: true,
      signature: sig,
      bundleId: res?.bundleId || res?.id || res?.body?.id || null,
      latencyMs: t1 - t0,
      aiDecision,
      tipLamportsUsed: tipToUse,
    };
  }

  // Failure — let caller decide on fallback
  const reason = res?.reason || res?.status || 'ENGINE_SEND_FAILED';
  return {
    engineAttempted: true,
    success: false,
    reason,
    error: res?.error,
    aiDecision,
  };
}

export default {
  ensureTipAndSerialize,
  attemptBuyViaEngine,
};
