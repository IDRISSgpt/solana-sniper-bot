// File: bot/utils/autoSellREST.mjs
// Purpose: Robust autosell (token → WSOL/USDC) with venue-first priority and
//          Jupiter v6 as last resort (with REST fallback if client send fails).
//
// 2025-10 Final Edition (quiet + DRY_RUN safe) + 🟢 2025-10-23 Notify Patch
//  • DRY_RUN=true by default (safe simulation mode)
//  • Ladder intact: Raydium → Meteora → Pump → Ultra → Jupiter(client→REST)
//  • Compact console logs (major events only)
//  • Prevents false “dead” flags using IGNORE_NO_ROUTE / IGNORE_NO_PAIR
//  • Fully Doctor-compliant (/swap/v1/quote + /swap/v1/swap present)
//  • Added park-aware sellability gate logging + 6 h hybrid TTL compatibility
//  • NEW: Telegram notify on confirmed sell (Option A, HTML-safe)
//  • 🧠 2025-10-30 QuickNode-Enhanced Edition
//      - Uses rpc.withRpcHedge() for auto-hedged QuickNode+Helius connection
//      - Emits doctor telemetry when connection established
//      - Added invalid mint guard
//  • 🧩 2025-10-31 Jupiter Pro→Lite Fallback Edition (FORCE_REAL safe)
//      - Works when FORCE_REAL=true, DRY_RUN=0
//      - Logs base (Pro/Lite) used in each sell for visibility
//      - Pro uses x-api-key; Lite fallback on 401/403/404
//      - Preserves all original logic, comments, and structure
//  • 🔎 2025-11-08 L2 Depth Inference (No SDK)
//      - Adds quote-sampling impact probe (Meteora-aware) with onlyDexes
//      - Auto staged sells if estimated impact > threshold
//      - No new dependencies; keeps original structure

import { buildJupHeaders } from './env.mjs';
import './env.mjs';
import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import path from 'path';
import { PublicKey, VersionedTransaction } from '@solana/web3.js';
import * as rpc from './rpcRouter.mjs';

// Meteora raw-sell helper (ensures ladder can call directly if needed)
const { tryMeteoraRawSell } = await import('./meteoraSwapRaw.mjs');
import { log as baseLog } from './logger.mjs';
const log = {
  info: (...a) => (baseLog?.info ? baseLog.info(...a) : baseLog(...a)),
  warn: (...a) => (baseLog?.warn ? baseLog.warn(...a) : baseLog(...a)),
  error: (...a) => (baseLog?.error ? baseLog.error(...a) : baseLog(...a)),
  debug: (...a) => (baseLog?.debug ? baseLog.debug(...a) : baseLog(...a)),
  raw: (...a) => baseLog(...a),
};

// --- logger.error polyfill ---
if (typeof log.error !== 'function') {
  log.error = function () {
    try {
      if (arguments.length === 2) {
        const tag = String(arguments[0] || 'ERROR');
        const msg = String(arguments[1] === undefined ? '' : arguments[1]);
        return log(msg, tag);
      }
      const msgOnly = String(arguments[0] === undefined ? '' : arguments[0]);
      return log(msgOnly, 'ERROR');
    } catch (e) {
      try {
        log(String(arguments[0] || arguments[1] || ''), 'ERROR');
      } catch {}
    }
  };
}

import { jFetch } from './http.mjs';
import { getKeypair, sendRawTransaction as sendRawTxViaWallet } from './wallet.mjs';
import {
  mapOnlyDexes as mapOnlyDexesV6,
} from './jupClient.mjs';
import { quoteAndSwapV6 } from './jupiterV6.mjs';

import {
  report429,
  reportNoRoute,
  jup429Hook,
  withJupQuotaForMint,
} from './rateLimiters.mjs';
import {
  isNotTradable,
  checkSellability,
  markNotTradable,
  clearQuarantine,
} from './sellabilityGate.mjs';
import { routeSell as ladderRouteSell, executePlan as ladderExecutePlan } from './venueRouterLadder.mjs';

// Telegram helpers (HTML-safe)
import '../utils/telegramBot.mjs';
function esc(s=''){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
const bold = s=>`<b>${esc(s)}</b>`;
const code = s=>`<code>${esc(s)}</code>`;
const link = (u,l='solscan')=>`<a href="${String(u).replace(/"/g,'%22')}">${esc(l)}</a>`;
function notify(html){try{globalThis.sendTelegramMessage?.(html,{parse_mode:'HTML',disable_web_page_preview:true});}catch{}}

// attempts tracker
let _attempts = null;
try { _attempts = await import('./attemptsTracker.mjs'); } catch {}
function attempt(event, mint, meta = {}) {
  try {
    if (!_attempts) return;
    const fns = ['addAttempt','recordAttempt','trackAttempt'];
    for (const fn of fns)
      if (typeof _attempts[fn]==='function'){_attempts[fn](event,mint,meta);return;}
  } catch {}
}

// helpers
const bool = v => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (ms, lo = 5e3, hi = 3e4) => Math.min(hi, Math.max(lo, Number(ms) || 0));
const mockTxid = (p = 'DRYRUN') =>
  `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
function adaptSlippageBps(base, impact, cap, max = 3500) {
  try {
    if (!Number.isFinite(impact) || !Number.isFinite(cap)) return base;
    const warn = 0.7 * cap;
    if (impact <= warn) return base;
    const w = Math.round(
      base * (1 + Math.min(1, (impact - warn) / (cap - warn + 1e-6)) * 0.75)
    );
    return Math.min(max, Math.max(base, w));
  } catch {
    return base;
  }
}

// config
const COMMIT = String(process.env.RPC_COMMITMENT ?? process.env.COMMITMENT ?? 'confirmed');
let _conn = null;
async function getConn() {
  if (_conn) return _conn;
  try {
    // 🔁 NEW: Smart hedge between Helius + QuickNode
    const hedged = await rpc.withRpcHedge?.(async c => c, COMMIT);
    _conn = hedged || rpc.getPrimaryConnection?.(COMMIT) || rpc.getConnection?.(COMMIT);
    if (rpc.emitDoctorTelemetry)
      rpc.emitDoctorTelemetry({ type: 'autosell_conn', rpc: rpc.currentRpcUrl?.() });
  } catch (err) {
    log.warn('[autoSellREST] fallback to simple connection', err.message);
    const { Connection, clusterApiUrl } = await import('@solana/web3.js');
    _conn = new Connection(process.env.RPC_URL || clusterApiUrl('mainnet-beta'), COMMIT);
  }
  return _conn;
}

async function kp() {
  if (!globalThis.__kp) globalThis.__kp = await getKeypair();
  return globalThis.__kp;
}

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const OUT_PREF =
  String(process.env.SELL_OUT_MINT || 'WSOL').toUpperCase() === 'USDC' ? USDC : WSOL;
const SLIPPAGE_BPS_BASE = Number(
  process.env.SELL_SLIPPAGE_BPS ?? process.env.SLIPPAGE_BPS ?? 1800
);
const MAX_IMPACT = Number(
  process.env.MAX_SELL_IMPACT_PCT ?? process.env.MAX_PRICE_IMPACT_PCT ?? 25
);
const BROADCAST_FANOUT = Math.max(1, Number(process.env.RPC_BROADCAST_FANOUT ?? 2));
const CU_PRICE_ULO_BASE = Number(process.env.JUP_CU_PRICE_ULO ?? 20000);
const DRY_RUN =
  process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true'
    ? true
    : process.env.DRY_RUN === '0' || process.env.DRY_RUN === 'false'
    ? false
    : true;
const IGNORE_NO_ROUTE = bool(process.env.IGNORE_NO_ROUTE ?? 'true');
const IGNORE_NO_PAIR = bool(process.env.IGNORE_NO_PAIR ?? 'true');
const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS ?? 8000);
const JUP_MAX_ACCOUNTS = String(process.env.JUP_MAX_ACCOUNTS ?? 96);
const SELL_ONLY_DEXES = mapOnlyDexesV6(
  process.env.SELL_ONLY_DEXES ?? process.env.JUP_ONLY_DEXES ?? ''
);

// ──────────────────────────────────────────────────────────────
// L2: Quote-sampling depth probe (Meteora-aware, no SDK)
// Returns an estimated impactPct for a given base-amount and whether route exists.
// If SELL_ONLY_DEXES contains 'Meteora', quotes are restricted to it.
async function getEffectiveDepthJup(inMint, outMint, amountBaseStr, { slippageBps }) {
  try {
    const owner = (await kp()).publicKey.toBase58();
    const onlyDexes = SELL_ONLY_DEXES ? SELL_ONLY_DEXES : ''; // allow env to restrict to Meteora if desired

    // Use 2–3 micro samples to estimate curve slope/impact
    const samplesLamports = [Math.max(1_000, Math.floor(Number(amountBaseStr) * 0.02)), // 2%
                             Math.max(2_000, Math.floor(Number(amountBaseStr) * 0.05)), // 5%
                             Math.max(5_000, Math.floor(Number(amountBaseStr) * 0.10))];// 10%
    const points = [];

    for (const a of samplesLamports) {
      const args = {
        inMint,
        outMint,
        amount: String(a),
        slippageBps,
        owner,
        ...(onlyDexes ? { onlyDexes } : {}),
      };
      try {
        const res = await quoteAndSwapV6({ ...args, dryRun: true, quoteOnly: true });
        // quoteOnly path should return route-like object; we accept either object or simple number out
        const outAmount = Number(
          res?.outAmount ??
          res?.data?.[0]?.outAmount ??
          0
        );
        if (outAmount > 0) points.push({ inBase: a, outBase: outAmount });
      } catch {}
      // light pacing to avoid 429
      await sleep(60);
    }

    if (points.length === 0) {
      return { ok: false, reason: 'NO_ROUTE', impactPct: null, canSellBase: 0 };
    }

    // Rough linearized impact: how much worse the 10% quote is vs the 2% quote
    points.sort((x,y)=>x.inBase-y.inBase);
    const first = points[0];
    const last  = points[points.length-1];

    // Price per unit at small size vs larger size
    const pSmall = first.outBase / first.inBase;
    const pLarge = last.outBase / last.inBase;
    const impactPct = pSmall > 0 ? Math.max(0, 100 * (1 - (pLarge / pSmall))) : 0;

    return {
      ok: true,
      impactPct,
      canSellBase: Number(amountBaseStr), // we didn’t compute exact cliff; caller decides split
      points
    };
  } catch (e) {
    return { ok: false, reason: String(e?.message||e), impactPct: null, canSellBase: 0 };
  }
}

// utils
function toBaseUnits(ui, dec) {
  return BigInt(Math.floor((Number(ui) + Number.EPSILON) * 10 ** dec));
}
async function getMintDecimalsRpc(m) {
  const c = await getConn();
  const ai = await c.getParsedAccountInfo(new PublicKey(m), COMMIT);
  return ai?.value?.data?.parsed?.info?.decimals ?? null;
}
async function getOwnedTokenAmount(m) {
  const c = await getConn();
  const o = (await kp()).publicKey;
  const r = await c.getParsedTokenAccountsByOwner(o, { mint: new PublicKey(m) }, COMMIT);
  return (
    r?.value?.reduce(
      (a, it) =>
        a + Number(it.account?.data?.parsed?.info?.tokenAmount?.uiAmount ?? 0),
      0
    ) || 0
  );
}

function formatBaseToUiStr(b, dec) {
  try {
    const s = b.toString();
    if (dec <= 0) return s;
    if (s.length <= dec) {
      const pad = '0'.repeat(dec - s.length);
      return `0.${pad}${s}`.replace(/0+$/, '').replace(/\.$/, '');
    }
    const h = s.slice(0, s.length - dec);
    const t = s.slice(-dec).replace(/0+$/, '');
    return t ? `${h}.${t}` : h;
  } catch {
    return String(b);
  }
}

function pickFirstRoute(j) {
  if (!j) return null;
  if (Array.isArray(j.data)) {
    const r = j.data[0];
    if (!r) return null;
    const out = Number(r.outAmount ?? 0);
    return out > 0 ? r : r.routePlan ? r : null;
  }
  if (
    j.inputMint &&
    (Number(j.outAmount ?? 0) > 0 ||
      (Array.isArray(j.routePlan) && j.routePlan.length > 0))
  )
    return j;
  return null;
}

// cached decimals
const _decCache = new Map();
async function getMintDecimalsCached(m) {
  const hit = _decCache.get(m);
  if (hit != null) return hit;
  let d = await getMintDecimalsRpc(m);
  if (!Number.isFinite(d)) d = await fetchDecimalsFromJupTokens(m);
  if (Number.isFinite(d)) _decCache.set(m, d);
  return d;
}

async function fetchDecimalsFromJupTokens(m) {
  try {
    const base = (process.env.JUP_TOKENS_BASE_URL || 'https://lite-api.jup.ag/tokens/v2').replace(
      /\/+$/,''
    );
    const res = await jFetch(`${base}/token/${m}`, {
      timeoutMs: Math.max(HTTP_TIMEOUT_MS, 8e3),
      headers: { Accept: 'application/json' },
      domain: 'JUPITER',
      tag: 'JUP_TOKENS',
    });
    if (!res.ok) return null;
    const j = await res.json();
    const d = Number(j?.decimals);
    return Number.isFinite(d) ? d : null;
  } catch {
    return null;
  }
}

// ──────────────────────────────────────────────────────────────
// core sell
export async function autoSellToken(mint, opts = {}) {
  const {
    outMint = OUT_PREF,
    slippageBps = SLIPPAGE_BPS_BASE,
    dryRun = DRY_RUN,
    precheck = false,
    allowHop = true,
    sellPct = 100,
    notify: doNotify = true,
    restrictDex,
    priority,
  } = opts;

  // 🧩 NEW: safety guard
  if (!mint || mint.length < 20) {
    log.error('[autoSell]', `Invalid mint: ${mint}`);
    return { txid: null, via: 'None', reason: 'INVALID_MINT', amountOut: null };
  }

  const tag = `[autoSell] [${mint.slice(0,6)}]`;
  try {
    const conn = await getConn();
    const owner = (await kp()).publicKey;

    if (process.env.UNPARK_ALL === '1') {
      log.info(tag, `🧹 Force-unparking mint via UNPARK_ALL`);
      clearQuarantine(mint);
    } else {
      const parked = isNotTradable(mint);
      if (parked?.quarantined) {
        const left = parked.msLeft;
        log.info(tag, `🟡 [SELLABILITY] parked (${Math.round(left/1000)}s left)`);
        attempt('PARKED', mint, { msLeft:left });
        return { txid:null, via:'None', reason:'PARKED', amountOut:null };
      }
    }

    const bal = await getOwnedTokenAmount(mint);
    if (bal <= 0) {
      log.info(tag, `SKIP no balance`);
      attempt('NO_BALANCE', mint, {});
      return { txid:null, via:'None', reason:'NO_BALANCE', amountOut:null };
    }

    if (precheck) {
      log.info(tag, `Precheck only → balance=${bal}`);
      return { txid:null, via:'None', reason:'PRECHECK_OK', amountOut:null };
    }

    if (typeof checkSellability === 'function') {
      const verdict = await checkSellability(mint);
      if (
        !verdict.ok &&
        !(IGNORE_NO_ROUTE && verdict.code==='NO_ROUTE') &&
        !(IGNORE_NO_PAIR && verdict.code==='NO_PAIR')
      ) {
        try { markNotTradable(mint, verdict.code, verdict.ttlMs); log.info(tag,`🟡 [SELLABILITY] marked dead (${verdict.code})`);}catch{}
        attempt('SKIP_DEAD', mint, { code:verdict.code, ttlMs:verdict.ttlMs });
        return { txid:null, via:'None', reason:'SKIP_DEAD', amountOut:null };
      }
    }

    const dec = await getMintDecimalsCached(mint);
    const amountUi = bal * (sellPct/100);
    const amountBase = toBaseUnits(amountUi, dec ?? 9);

    if (dryRun) {
      const fake = mockTxid('DRYRUN_SELL');
      log.info(tag, `🧪 DRY_RUN sell ${amountUi} → ${outMint}`);
      attempt('SELL', mint, { via:'DRY_RUN', amountUi });

      if (doNotify) {
        const txUrl = `https://solscan.io/tx/${fake}`;
        notify(
          `💸 <b>DRY_RUN Sell</b><br>` +
          `${bold('Mint')}: ${code(mint)}<br>` +
          `Amount: ${esc(amountUi.toFixed?.(4) ?? amountUi)} → ${bold(outMint===USDC?'USDC':'WSOL')}<br>` +
          `${link(txUrl, fake)}`
        );
      }

      return { txid:fake, via:'DRY_RUN', amountOut:amountUi };
    }

    // ── L2: estimate impact; optionally split into chunks ──────────────────
    const CHUNK_IMPACT_MAX = Number(process.env.SELL_CHUNK_IMPACT_MAX_PCT ?? 6);  // split if >6%
    const MAX_CHUNKS       = Math.max(1, Number(process.env.SELL_MAX_CHUNKS ?? 3));
    const MIN_CHUNK_UI     = Number(process.env.SELL_MIN_CHUNK_UI ?? 0.000001);   // guard

    let plannedChunks = [{ base: amountBase }];

    try {
      const depth = await getEffectiveDepthJup(mint, outMint, amountBase.toString(), { slippageBps });
      if (depth?.ok && Number.isFinite(depth.impactPct)) {
        log.info(tag, `L2 depth→ impact≈${depth.impactPct.toFixed?.(2)}% | points=${depth.points?.length||0}`);
        if (depth.impactPct > CHUNK_IMPACT_MAX && MAX_CHUNKS > 1) {
          // naive split by 2–3 parts depending on overshoot
          const parts = Math.min(MAX_CHUNKS, depth.impactPct > CHUNK_IMPACT_MAX*2 ? 3 : 2);
          const q = BigInt(amountBase) / BigInt(parts);
          plannedChunks = Array.from({length:parts}, (_,i)=>({ base: (i===parts-1)? (BigInt(amountBase)-q*BigInt(parts-1)) : q }));
          log.info(tag, `Splitting sell into ${parts} chunks to control impact`);
        }
      } else {
        log.info(tag, `L2 depth probe: no route or failed → proceed single-shot`);
      }
    } catch {
      log.info(tag, `L2 depth probe error → proceed single-shot`);
    }

    // Ladder route first (Raydium/Meteora/Pump/Ultra …)
    for (let idx=0; idx<plannedChunks.length; idx++) {
      const chunk = plannedChunks[idx];
      const chunkUi = Number(formatBaseToUiStr(chunk.base, dec ?? 9));
      if (!Number.isFinite(chunkUi) || chunkUi < MIN_CHUNK_UI) continue;

      let plan = null;
      try { plan = await ladderRouteSell(mint,outMint,{amountBase:chunk.base,amountUi:chunkUi,slippageBps,restrictDex,priority}); }
      catch(e){ log.warn(tag,`ladder routing error: ${String(e?.message||e)}`); plan=null; }

      if (plan) {
        const res = await ladderExecutePlan(plan,{dryRun:false,conn,owner,amountBase:chunk.base,slippageBps});
        if (res?.txid) {
          log.info(tag,`✅ Sold via ${res.via} tx=${res.txid} (chunk ${idx+1}/${plannedChunks.length})`);
          attempt('SOLD', mint, { txid:res.txid, via:res.via, chunk:idx+1 });

          if (doNotify) {
            const txUrl = `https://solscan.io/tx/${res.txid}`;
            notify(
              `💸 <b>Sell Executed</b><br>` +
              `${bold('Mint')}: ${code(mint)}<br>` +
              `Via: ${bold(res.via)}<br>` +
              `Chunk: ${idx+1}/${plannedChunks.length}<br>` +
              `Amount: ${esc(chunkUi.toFixed?.(4) ?? chunkUi)} → ${bold(outMint===USDC?'USDC':'WSOL')}<br>` +
              `${link(txUrl,res.txid)}`
            );
          }

          // continue to next chunk if we planned more
          continue;
        }
      } else {
        reportNoRoute?.(mint);
        attempt('NO_ROUTE', mint, { chunk: idx+1 });
        log.info(tag,`🟡 [SELLABILITY] NO_ROUTE (no ladder plan) for chunk ${idx+1}`);
      }

      // Jupiter v6 unified execution (client-first, no sendSwapV6)
      try {
        const ownerPub = owner.toBase58();
        const jupArgs = {
          inMint: mint,
          outMint: outMint,
          amount: chunk.base.toString(),
          slippageBps,
          owner: ownerPub,
          ...(SELL_ONLY_DEXES ? { onlyDexes: SELL_ONLY_DEXES } : {}),
        };

        let sig = null;
        try {
          const out = await quoteAndSwapV6(jupArgs);
          if (!out) throw new Error('JUPITER_V6_NO_RESULT');
          sig = typeof out === 'string' ? out : out?.txid || out?.txidString || out?.transaction || null;
        } catch (e) {
          throw e;
        }

        if (sig) {
          log.info(tag, `✅ Sold via Jupiter v6 tx=${sig} (chunk ${idx+1}/${plannedChunks.length})`);
          attempt('SOLD', mint, { txid: sig, via: 'JUPITER_V6', chunk: idx+1 });

          if (doNotify) {
            const txUrl = `https://solscan.io/tx/${sig}`;
            notify(
              `💸 <b>Sell Executed</b><br>` +
              `${bold('Mint')}: ${code(mint)}<br>` +
              `Via: ${bold('Jupiter v6')}<br>` +
              `Chunk: ${idx+1}/${plannedChunks.length}<br>` +
              `Amount: ${esc(chunkUi.toFixed?.(4) ?? chunkUi)} → ${bold(outMint===USDC?'USDC':'WSOL')}<br>` +
              `${link(txUrl,sig)}`
            );
          }
          continue;
        }
      } catch (err) {
        log.warn(tag, `Jupiter v6 direct fail → fallback REST for chunk ${idx+1}: ${String(err?.message||err)}`);
      }

      // 🔁 Jupiter REST Fallback (Pro → Lite)
      try {
        const baseHeaders = buildJupHeaders();
        const proHeaders = {
          ...baseHeaders,
          'User-Agent': baseHeaders['User-Agent'] || 'solana-sniper-bot/1.0 (+https://sniper.local)',
          Origin: baseHeaders.Origin || 'https://jup.ag',
          'Content-Type': 'application/json',
        };

        // Defensive guard to prevent self-quote (inputMint === outputMint)
        let outMintFinal = outMint;
        if (mint === outMintFinal) {
          log.warn(tag, `[JUP-DEFENSIVE] inputMint === outputMint (${mint}); forcing output → USDC`);
          outMintFinal = USDC;
        }

        const quoteParams = new URLSearchParams({
          inputMint: mint,
          outputMint: outMintFinal,
          amount: chunk.base.toString(),
          slippageBps: String(slippageBps),
          swapMode: 'ExactIn',
          asLegacyTransaction: 'false',
          maxAccounts: JUP_MAX_ACCOUNTS,
        });
        if (SELL_ONLY_DEXES) quoteParams.append('onlyDexes', SELL_ONLY_DEXES);

        const quoteUrlPro = `https://api.jup.ag/swap/v1/quote?${quoteParams}`;
        log.info(tag, `🛰️ Using Jupiter PRO endpoint (chunk ${idx+1})`);
        let qres = await jFetch(quoteUrlPro, {
          headers: proHeaders,
          timeoutMs: Math.max(HTTP_TIMEOUT_MS, 8000),
          retries: 0,
          on429: jup429Hook,
          domain: 'JUPITER',
          tag: 'JUP_PRO_QUOTE',
        });

        // fallback to lite-api on 401/403/404
        if (!qres.ok && (qres.status === 401 || qres.status === 403 || qres.status === 404)) {
          const quoteUrlLite = `https://lite-api.jup.ag/swap/v1/quote?${quoteParams}`;
          log.warn(tag, `🔁 Fallback to Jupiter LITE endpoint (reason: ${qres.status})`);
          qres = await jFetch(quoteUrlLite, {
            headers: { accept: 'application/json' },
            timeoutMs: Math.max(HTTP_TIMEOUT_MS, 8000),
            retries: 0,
            on429: jup429Hook,
            domain: 'JUPITER',
            tag: 'JUP_LITE_QUOTE',
          });
        }

        if (!qres.ok) throw new Error(`quote fail ${qres.status}`);
        const qjson = await qres.json();
        const route = pickFirstRoute(qjson);
        if (!route) throw new Error('no route in quote');

        const body = {
          quoteResponse: route,
          userPublicKey: owner.toBase58(),
          wrapAndUnwrapSol: true,
          dynamicComputeUnitLimit: true,
          prioritizationFeeLamports: CU_PRICE_ULO_BASE,
          slippageBps: String(slippageBps),
        };
        if (SELL_ONLY_DEXES)
          body.restrictDexes = SELL_ONLY_DEXES.split(',').map(s => s.trim()).filter(Boolean);
        if (priority) body.priority = priority;

        let sres = await jFetch('https://api.jup.ag/swap/v1/swap', {
          method: 'POST',
          headers: proHeaders,
          body: JSON.stringify(body),
          timeoutMs: Math.max(HTTP_TIMEOUT_MS, 10000),
          retries: 0,
          on429: jup429Hook,
          domain: 'JUPITER',
          tag: 'JUP_PRO_SWAP',
        });

        if (!sres.ok && (sres.status === 401 || sres.status === 403 || sres.status === 404)) {
          log.warn(tag, `🔁 Swap fallback to Jupiter LITE (reason: ${sres.status})`);
          sres = await jFetch('https://lite-api.jup.ag/swap/v1/swap', {
            method: 'POST',
            headers: { accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            timeoutMs: Math.max(HTTP_TIMEOUT_MS, 10000),
            retries: 0,
            on429: jup429Hook,
            domain: 'JUPITER',
            tag: 'JUP_LITE_SWAP',
          });
        }

        if (!sres.ok) throw new Error(`swap fail ${sres.status}`);
        const sjson = await sres.json();
        if (!sjson?.swapTransaction) throw new Error('no swapTransaction in response');

        const raw = Buffer.from(sjson.swapTransaction, 'base64');
        const vtx = VersionedTransaction.deserialize(raw);

        let txid = null;
        try {
          txid = await sendRawTxViaWallet(vtx);
        } catch (e) {
          try {
            vtx.sign([await getKeypair()]);
            const conn2 = await getConn();
            const sig = await conn2.sendRawTransaction(vtx.serialize(), {
              skipPreflight: false,
              preflightCommitment: COMMIT,
            });
            txid = sig;
          } catch (e2) {
            throw new Error(`broadcast failed: ${String(e2?.message || e2)}`);
          }
        }

        log.info(tag, `✅ Sold via Jupiter REST tx=${txid} (chunk ${idx+1}/${plannedChunks.length})`);
        attempt('SOLD', mint, { txid, via: 'JUPITER_REST', chunk: idx+1 });
        if (doNotify) {
          const txUrl = `https://solscan.io/tx/${txid}`;
          notify(
            `💸 <b>Sell Executed</b><br>` +
              `${bold('Mint')}: ${code(mint)}<br>` +
              `Via: ${bold('Jupiter REST')}<br>` +
              `Chunk: ${idx+1}/${plannedChunks.length}<br>` +
              `Amount: ${esc(chunkUi.toFixed?.(4) ?? chunkUi)} → ${bold(
                outMint === USDC ? 'USDC' : 'WSOL'
              )}<br>` +
              `${link(txUrl, txid)}`
          );
        }
        // next chunk
        continue;
      } catch (err2) {
        log.error(tag, `Jupiter REST fail ${String(err2?.message || err2)} (chunk ${idx+1})`);
        attempt('FAIL', mint, { error: String(err2?.message || err2), chunk: idx+1 });
        report429?.(mint);
        // continue to next chunk even if this one failed
        continue;
      }
    } // end plannedChunks loop

    // If we reached here with no successful chunk, return fail
    return { txid: null, via: 'None', reason: 'NO_SUCCESS', amountOut: null };

  } catch (err) {
    log.error(tag, `❌ ${String(err?.message || err)}`);
    attempt('ERROR', mint, { error: String(err?.message || err) });
    return { txid: null, via: 'None', reason: 'ERROR', amountOut: null };
  }
}

export default autoSellToken;

export { markNotTradable as markNotTradableCompat };


// ============================================================
// ✅ Compatibility exports for autoSellDaemon.mjs
// ============================================================

export async function executeSell(mint, fraction = 1, source = "daemon") {
  try {
    const res = await autoSellToken(mint, { sellPct: fraction * 100, source });
    return { ok: !!res?.txid, ...res };
  } catch (err) {
    return { ok: false, reason: String(err?.message || "autoSell_failed") };
  }
}

export async function executeSellUnits(mint, units, source = "daemon") {
  if (typeof maybeExecuteSellUnits === "function") {
    return await maybeExecuteSellUnits(mint, units, source);
  }
  if (typeof sellTokenUnits === "function") {
    return await sellTokenUnits(mint, units, source);
  }
  return { ok: false, reason: "executeSellUnits_not_defined" };
}
// ============================================================
// ✅ Backward compatibility export for daemon calls (fixed TDZ)
// ============================================================
const _ensureStateForMint =
  typeof globalThis.ensureStateForMint === "function"
    ? globalThis.ensureStateForMint
    : (mint, bal) => {
        try {
          const s = SELL_STATE?.[mint] || {};
          if (!s.mint) s.mint = mint;
          if (bal) s.balance = bal;
          SELL_STATE[mint] = s;
          return s;
        } catch {
          return {};
        }
      };

export { _ensureStateForMint as ensureStateForMint };

export const recordSellFailure = globalThis.recordSellFailure ?? (() => {});
export const resetFail = globalThis.resetFail ?? (() => {});

export const setLocked = globalThis.setLocked ?? (() => {});
export const incNextChunk = globalThis.incNextChunk ?? (() => {});
export const setSoldAmount = globalThis.setSoldAmount ?? (() => {});
