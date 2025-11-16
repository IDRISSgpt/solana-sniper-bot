// File: bot/utils/jitoBroadcast.mjs
// Lightweight Jito broadcaster with RPC fallback + hedged confirmation.
// Works with VersionedTransaction, returns { ok, sig, feeLamports?, via, reason? }.
//
// FINAL PATCH (2025-11-04):
// - Adds visible logging for QuickNode priorityFee passed in.
// - Skips duplicate compute attachment if already present.
// - Fallbacks to env CU price if no priorityFee.
// - Keeps full parity with sendTx.mjs ULTRA/Jito ladder.

const _NODE_MAJOR = Number((process.versions.node || '0').split('.')[0] || 0);
if (_NODE_MAJOR < 18) {
  console.error(`[jitoBroadcast] ❌ Node v18+ required. Detected ${process.versions.node}.`);
  throw new Error('NODE_MIN_VERSION_18');
}

import dotenv from 'dotenv';
dotenv.config();

import bs58 from 'bs58';
import {
  VersionedTransaction,
  TransactionMessage,
  ComputeBudgetProgram,
  PublicKey,
} from '@solana/web3.js';
import { jFetch } from './http.mjs';
import { log } from './logger.mjs';
import * as rpc from './rpcRouter.mjs';
import { withJitoQuota, jitoReport429, report429 } from './rateLimiters.mjs';

const JITO_ENABLED      = String(process.env.JITO_ENABLED ?? 'true') === 'true';
const JITO_TIMEOUT_MS   = Math.max(400, Number(process.env.JITO_TIMEOUT_MS ?? 1200));
const JITO_CONFIRM_MS   = Math.max(2000, Number(process.env.JITO_CONFIRM_MS ?? 9000));
const JITO_SHADOW_RPC   = String(process.env.JITO_SHADOW_RPC ?? 'true') === 'true';
const JITO_SKIP_CONFIRM = String(process.env.JITO_SKIP_CONFIRM ?? 'false') === 'true';
const DEFAULT_ENCODING  = String(process.env.JITO_ENCODING || 'base64').toLowerCase();

function parseList(v) {
  return String(v || '')
    .split(/[\s,;]+/g)
    .map((s) => s.trim())
    .filter(Boolean);
}

const DEFAULT_TX_URLS = [
  'https://ny.mainnet.block-engine.jito.wtf/api/v1/transactions',
  'https://amsterdam.mainnet.block-engine.jito.wtf/api/v1/transactions',
  'https://frankfurt.mainnet.block-engine.jito.wtf/api/v1/transactions',
  'https://tokyo.mainnet.block-engine.jito.wtf/api/v1/transactions',
];
const DEFAULT_BUNDLE_URLS = ['https://bundles.jito.wtf/api/v1/bundles'];

const TX_URLS = parseList(process.env.JITO_URLS).length
  ? parseList(process.env.JITO_URLS)
  : DEFAULT_TX_URLS;
const BUNDLE_URLS = parseList(process.env.JITO_BUNDLE_URLS || process.env.JITO_BUNDLE_URL || '');

function buildHeaders() {
  try {
    if (process.env.JITO_HEADERS) {
      const h = JSON.parse(process.env.JITO_HEADERS);
      if (h && typeof h === 'object') return { ...h };
    }
  } catch {}
  const h = {};
  if (process.env.JITO_API_KEY) h['x-api-key'] = process.env.JITO_API_KEY.trim();
  if (process.env.JITO_AUTH_BEARER)
    h['Authorization'] = `Bearer ${process.env.JITO_AUTH_BEARER.trim()}`;
  return h;
}
const EXTRA_HEADERS = buildHeaders();

export const jitoEnabled = () =>
  JITO_ENABLED && (TX_URLS.length > 0 || BUNDLE_URLS.length > 0);

/* -------------------------------- encoding -------------------------------- */
function vtxBytes(vtx) {
  if (!(vtx instanceof VersionedTransaction)) {
    throw new Error('jitoBroadcast: expected VersionedTransaction');
  }
  return vtx.serialize();
}
function bytesToBase64(u8) {
  return Buffer.from(u8).toString('base64');
}
function bytesToBase58(u8) {
  return bs58.encode(u8);
}
function payloadFrom(vtxs, enc) {
  return vtxs.map((v) => {
    const b = vtxBytes(v);
    return enc === 'base58' ? bytesToBase58(b) : bytesToBase64(b);
  });
}
function needFlipEncoding(status, text = '') {
  if (status !== 400 && status !== 415) return false;
  const t = String(text).toLowerCase();
  return (
    t.includes('base64') ||
    t.includes('base58') ||
    t.includes('invalid base') ||
    t.includes('encoding')
  );
}

/* --------------------------------- helpers --------------------------------- */
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function extractSig(vtx) {
  try {
    return vtx.signatures?.[0] ? bs58.encode(vtx.signatures[0]) : null;
  } catch {
    return null;
  }
}

/* ------------------------------- low-level post ---------------------------- */
async function postJson(url, body) {
  const res = await withJitoQuota(() =>
    jFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        accept: 'application/json',
        ...EXTRA_HEADERS,
      },
      body: JSON.stringify(body),
      timeoutMs: JITO_TIMEOUT_MS,
      retries: 0,
      tag: 'JITO',
      domain: 'JITO',
      on429: (msOrRes) => {
        try {
          jitoReport429(msOrRes);
        } catch {}
      },
    })
  );
  const text = await res.text().catch(() => '');
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { res, text, json };
}

function isBundleUrl(url) {
  return /\/bundles(\b|\/)/i.test(String(url));
}
function isTransactionsUrl(u) {
  return /\/transactions(\b|\/)/i.test(String(u));
}

/* ----------------------------- broadcast race ----------------------------- */
async function tryOneEndpoint(url, txs, enc) {
  const bodyA = isBundleUrl(url)
    ? { transactions: payloadFrom(txs, enc) }
    : { transactions: payloadFrom(txs, enc) };
  let { res, text, json } = await postJson(url, bodyA);
  if (res.ok) return { ok: true, url, status: res.status, json, usedEncoding: enc };

  if (!res.ok && isTransactionsUrl(url)) {
    const bodyB = { transaction: payloadFrom(txs.slice(0, 1), enc)[0] };
    ({ res, text, json } = await postJson(url, bodyB));
    if (res.ok) return { ok: true, url, status: res.status, json, usedEncoding: enc };
  }

  if (needFlipEncoding(res.status, text)) {
    const flipped = enc === 'base64' ? 'base58' : 'base64';
    const bodyAf = isBundleUrl(url)
      ? { transactions: payloadFrom(txs, flipped) }
      : { transactions: payloadFrom(txs, flipped) };
    ({ res, text, json } = await postJson(url, bodyAf));
    if (res.ok)
      return { ok: true, url, status: res.status, json, usedEncoding: flipped };

    if (!res.ok && isTransactionsUrl(url)) {
      const bodyBf = { transaction: payloadFrom(txs.slice(0, 1), flipped)[0] };
      ({ res, text, json } = await postJson(url, bodyBf));
      if (res.ok)
        return { ok: true, url, status: res.status, json, usedEncoding: flipped };
    }
  }

  return { ok: false, url, status: res.status, text: (text || '').slice(0, 240) };
}

async function broadcastRace(txs, enc) {
  const urls = shuffle([...TX_URLS, ...BUNDLE_URLS]);
  const tasks = urls.map((url) =>
    tryOneEndpoint(url, txs, enc).then(
      (r) => (r.ok ? r : Promise.reject(r)),
      (e) => Promise.reject({ ok: false, url, error: String(e?.message || e) })
    )
  );
  try {
    const winner = await Promise.any(tasks);
    return {
      ok: true,
      url: winner.url,
      status: winner.status,
      usedEncoding: winner.usedEncoding || enc,
      json: winner.json,
    };
  } catch (agg) {
    const errors = Array.isArray(agg?.errors) ? agg.errors : [];
    const had429 = errors.some((e) => (e?.status | 0) === 429);
    if (had429) {
      try {
        report429(15000);
      } catch {}
    }
    const detail = errors.map((e) => `${e.url || ''}#${e.status || ''}`).join(', ');
    return { ok: false, reason: 'ALL_RELAYS_FAILED', detail };
  }
}

/* -------------------- attach priority compute safely -------------------- */
function attachPriorityToVtx(originalVtx, microLamports) {
  try {
    if (!Number.isFinite(+microLamports)) return originalVtx;
    const payer = originalVtx?.message?.staticAccountKeys?.[0];
    if (!payer) return originalVtx;
    const alreadyHasCompute =
      (originalVtx.message.compiledInstructions || []).some((ix) =>
        String(ix.programIdIndex).includes('ComputeBudget')
      );
    if (alreadyHasCompute) return originalVtx;
    const computeIx = ComputeBudgetProgram.setComputeUnitPrice({
      microLamports: Math.max(1, Math.floor(+microLamports)),
    });
    const msg = new TransactionMessage({
      payerKey: new PublicKey(payer),
      recentBlockhash: originalVtx.message.recentBlockhash,
      instructions: [computeIx, ...originalVtx.message.compiledInstructions],
    }).compileToV0Message();
    const newVtx = new VersionedTransaction(msg);
    try {
      newVtx.signatures = originalVtx.signatures || [];
    } catch {}
    return newVtx;
  } catch (e) {
    log(`[JITO] ⚠️ attachPriorityToVtx failed: ${e?.message || e}`, 'TX');
    return originalVtx;
  }
}

/* ----------------------------- public entrypoints -------------------------- */
export async function sendViaJito(
  vtx,
  { commitment = 'confirmed', priorityFee = null } = {}
) {
  if (!jitoEnabled()) return { ok: false, reason: 'JITO_DISABLED' };

  if (!(vtx instanceof VersionedTransaction)) {
    return { ok: false, reason: 'NOT_VERSIONED_TX' };
  }

  const sig = extractSig(vtx);
  if (!sig) return { ok: false, reason: 'NO_SIGNATURE' };

  const fallbackFee =
    Number(process.env.CU_PRICE_MICROLAMPORTS) ||
    Number(process.env.PRIORITY_FEE_LAMPORTS) ||
    1000;
  const useFee = Number.isFinite(+priorityFee) ? +priorityFee : fallbackFee;
  log(`[JITO] ⚙️ priorityFee=${useFee} μLamports`, 'TX');

  const vtxToBroadcast = attachPriorityToVtx(vtx, useFee);

  const encPref = DEFAULT_ENCODING === 'base58' ? 'base58' : 'base64';
  const br = await broadcastRace([vtxToBroadcast], encPref);
  if (!br.ok) {
    log(`[JITO] ❌ relay broadcast failed: ${br.reason || br.detail || 'unknown'}`, 'TX');
    return { ok: false, reason: 'BROADCAST_FAIL' };
  }
  log(
    `[JITO] 🚀 broadcasted to ${br.url} (${br.status}) enc=${br.usedEncoding || encPref} | sig=${sig}`,
    'TX'
  );

  if (JITO_SKIP_CONFIRM) {
    return { ok: true, sig, feeLamports: null, via: 'jito' };
  }

  const conn = rpc.getConnection(commitment);
  try {
    const conf = await Promise.race([
      rpc.confirmSignatureHedge(sig, commitment),
      sleep(Math.max(2000, JITO_CONFIRM_MS)),
    ]);
    if (conf && (!conf.value || !conf.value.err)) {
      let feeLamports = null;
      try {
        const txinfo = await conn.getTransaction(sig, {
          commitment,
          maxSupportedTransactionVersion: 0,
        });
        feeLamports = txinfo?.meta?.fee ?? null;
      } catch {}
      return { ok: true, sig, feeLamports, via: 'jito' };
    }
  } catch (e) {
    log(`[JITO] ⚠️ hedged confirm error: ${e?.message || e}`, 'TX');
  }

  if (JITO_SHADOW_RPC) {
    try {
      const fanout = Number(process.env.RPC_BROADCAST_FANOUT ?? 2);
      let shadowSig;
      try {
        shadowSig = await rpc.broadcastRawTransaction(vtxToBroadcast, {
          commitment,
          skipPreflight: false,
          maxRetries: 3,
          fanout,
        });
        log(`[JITO] 🟰 shadow RPC send accepted sig=${shadowSig}`, 'TX');
      } catch (err) {
        const rpcUrl = rpc.currentRpcUrl?.() || 'unknown';
        const m = String(err?.message || err || '');
        if (/429|Too Many Requests|ECONN|ENOTFOUND|timeout|socket|fetch/i.test(m)) {
          try {
            rpc.reportRpcFailure?.(rpcUrl, m);
          } catch {}
        }
        if (/already processed|already been processed|duplicate/i.test(m)) {
          shadowSig = sig;
          log(`[JITO] ℹ️ RPC reported already processed — confirming original sig=${sig}`, 'TX');
        } else {
          throw err;
        }
      }

      if (JITO_SKIP_CONFIRM) {
        return { ok: true, sig: shadowSig, feeLamports: null, via: 'jito+rpc' };
      }

      const conf = await Promise.race([
        rpc.confirmSignatureHedge(shadowSig, commitment),
        sleep(Math.max(3000, JITO_CONFIRM_MS)),
      ]);
      if (conf && conf.value && conf.value.err)
        throw new Error(`TX_FAILED:${JSON.stringify(conf.value.err)}`);

      let feeLamports = null;
      try {
        const txinfo = await conn.getTransaction(shadowSig, {
          commitment,
          maxSupportedTransactionVersion: 0,
        });
        feeLamports = txinfo?.meta?.fee ?? null;
      } catch {}
      return { ok: true, sig: shadowSig, feeLamports, via: 'jito+rpc' };
    } catch (e) {
      log(`[JITO] ⚠️ shadow RPC failed: ${e?.message || e}`, 'TX');
    }
  }

  return { ok: false, reason: 'NOT_CONFIRMED_IN_TIME', sig };
}

export async function sendVtxWithJito(
  vtx,
  { commitment = 'confirmed', priorityFee = null } = {}
) {
  if (jitoEnabled()) {
    const j = await sendViaJito(vtx, { commitment, priorityFee });
    if (j.ok && j.sig) {
      return { sig: j.sig, feeLamports: j.feeLamports ?? null, via: j.via || 'jito' };
    }
    log(`[JITO] falling back to RPC send (reason=${j.reason || 'unknown'})`, 'TX');
  }

  const fallbackFee =
    Number(process.env.CU_PRICE_MICROLAMPORTS) ||
    Number(process.env.PRIORITY_FEE_LAMPORTS) ||
    1000;
  const useFee = Number.isFinite(+priorityFee) ? +priorityFee : fallbackFee;

  const vtxToSend = attachPriorityToVtx(vtx, useFee);

  const fanout = Number(process.env.RPC_BROADCAST_FANOUT ?? 2);
  const sig = await rpc.broadcastRawTransaction(vtxToSend, {
    commitment,
    skipPreflight: false,
    maxRetries: 3,
    fanout,
  });

  if (JITO_SKIP_CONFIRM) {
    return { sig, feeLamports: null, via: 'rpc' };
  }

  const conf = await rpc.confirmSignatureHedge(sig, commitment);
  if (conf && conf.value && conf.value.err)
    throw new Error(`TX_FAILED: ${JSON.stringify(conf.value.err)}`);

  let feeLamports = null;
  try {
    const conn = rpc.getConnection(commitment);
    const txinfo = await conn.getTransaction(sig, {
      commitment,
      maxSupportedTransactionVersion: 0,
    });
    feeLamports = txinfo?.meta?.fee ?? null;
  } catch {}
  return { sig, feeLamports, via: 'rpc' };
}
