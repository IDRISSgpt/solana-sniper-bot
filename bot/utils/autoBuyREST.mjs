
// File: bot/utils/autoBuyREST.mjs
// Purpose: Controlled auto-buy path with Ultra → Raw → Jupiter fallback.
// - Ultra-first (if ULTRA_ENABLED && ultraClient available)
// - Raw (Raydium/Meteora) opportunistic fast-paths
// - Jupiter v6 last-resort (client v6 → REST /swap fallback)
// - Shared rate-limits, cooldowns, HTML-safe Telegram pings, hedged RPC,
//   optional PnL/attempts/missed trackers, momentum + AI mint-gate.
// Doctor markers required elsewhere: '/swap/v1/quote' + '/swap/v1/swap' (kept as markers in comments).
//
// PATCH SUMMARY (kept and preserved):
// - DRY_RUN support, normalizeArgs(), step wrapper usage, holdings ledger, and
//   Auto-retry addition for "route not ready / not tradable" responses.
// - ENV knobs for retry/backoff provided at top of file and used below.
//
// Notes:
// - This is a cleaned, deduplicated, and annotated single-file implementation.
// - Syndica references removed (per request).
// - Keep comments/doc sections intact; no logical features removed.
// - Copy-paste this entire file to replace existing `bot/utils/autoBuyREST.mjs`.
//
// -----------------------------------------------------------------------------

import './env.mjs';
import dotenv from 'dotenv';

import {
  buildFullQuotePackage,
  buildFullSwapPackage,
  applyJupHeaders,
  classifyJupErrorStatus,
  rotateJupKey,
  getCurrentJupKey
} from "./jupBase.mjs";

import {
  getActiveJupTier,
  getJupBaseUrl,
  buildJupHeaders
} from "./env.mjs";
dotenv.config();

import fs from 'fs';
import path from 'path';
import { VersionedTransaction } from '@solana/web3.js';
import './telegramBot.mjs';

import { getKeypair, getWalletBalance } from './wallet.mjs';
import { sendTx } from './sendTx.mjs';
import { log } from './logger.mjs';
import { jFetch } from './http.mjs';
import * as rpc from './rpcRouter.mjs';
import { pumpTradeLocalBuy } from './pumpPortal.mjs';

import {
  quoteV6 as jupClientQuoteV6,
  sendSwapV6,
  mapOnlyDexes
} from './jupClient.mjs';

// Legacy alias preserved for downstream code
const mapOnlyDexesV6 = mapOnlyDexes;

import { warmupRateLimiters } from './rateLimiters.mjs';
import getDexscreenerSnapshot from "./getDexscreenerSnapshot.mjs";
import './wsLiqSignals.mjs';
//import { getTokenInfo } from './tokenInfo.mjs';
//import { traceBuyDecision } from "../diagnostics/decisionTrace.mjs";
import { quoteAndSwapV6 as _origQuoteAndSwapV6 } from './jupiterV6.mjs';
import { recordBuyAuditAttempt as recordBuyAuditAttempt_import } from "../diagnostics/buyPathAudit.mjs";
import { appendProbeBuy } from "./probeQueue.mjs";

async function _emitBuyAudit(event) {
  try { recordBuyAuditAttempt_import(event); } catch {}
}

// ---------------------------------------------------------------------------
// FIXED WRAPPER — no undefined J, all LOG() calls, correct argument promotion
// ---------------------------------------------------------------------------
async function quoteAndSwapV6_wrapper(opts = {}) {
  try {
    const inputMint =
      opts.inputMint ||
      opts.inMint ||
      opts.fromMint ||
      null;

    const outputMint =
      opts.outputMint ||
      opts.outMint ||
      opts.toMint ||
      null;

    const amount =
      Number(opts.amount ||
             opts.inAmount ||
             opts.amountLamports ||
             0);

    const slippageBps =
      Number(opts.slippageBps ||
             opts.slippage ||
             900);

    const lpSol = opts.lpSol || null;

    if (!inputMint || !outputMint) {
      LOG(`[JUP-EXEC] ❌ wrapper ERROR: Missing inputMint/outputMint`, 'JUP-EXEC');
      LOG(`[JUP-EXEC]     inputMint = ${inputMint}`, 'JUP-EXEC');
      LOG(`[JUP-EXEC]     outputMint = ${outputMint}`, 'JUP-EXEC');
      return {
        ok: false,
        reason: "WRAPPER_MISSING_MINTS",
        raw: null
      };
    }

    LOG(
      `[JUP-EXEC] wrapper start inMint=${inputMint} outMint=${outputMint} amount=${amount}`,
      'JUP-EXEC'
    );

    const finalArgs = {
      inputMint,
      outputMint,
      amount,
      slippageBps,
      lpSol
    };

    const raw = await _origQuoteAndSwapV6(finalArgs);

    if (raw?.ok && raw.txid) {
      LOG(`[JUP-EXEC] wrapper OK mint=${outputMint} tx=${raw.txid}`, 'JUP-EXEC');
    } else {
      LOG(
        `[JUP-EXEC] wrapper NO_TXID mint=${outputMint} reason=${raw?.reason || 'unknown'}`,
        'JUP-EXEC'
      );
    }

    return raw;
  } catch (e) {
    LOG(`[JUP-EXEC] wrapper ERROR: ${e?.message || e}`, 'JUP-EXEC');
    return {
      ok: false,
      reason: "WRAPPER_EXCEPTION",
      exception: String(e),
    };
  }
}


LOG(`[INIT] autoBuyREST is using quoteAndSwapV6_wrapper`, 'INIT');
import getJupLpEstimate from "./getJupLpEstimate.mjs";
function audit(payload) {
  try { recordBuyAuditAttempt_import(payload); } catch {}
}

import {
  withJupQuotaForMint,
  report429,
  isJupCooling,
  reportNoRoute,
  reportNotTradable,
  reportSellRouteNotReady,
  mintSetCooldown,
  mintCooldownRemainingMs,
  jup429Hook,
  reportMintBackoff,
  isMintCooling
} from './rateLimiters.mjs';

// Optional Ultra + raw venues
let ULTRA_ENABLED = String(process.env.ULTRA_ENABLED ?? 'false') === 'true';
let ultraSwapFn = null;
try {
  const m = await import('./ultraClient.mjs');
  if (typeof m?.ultraSwap === 'function') ultraSwapFn = m.ultraSwap;
  else ULTRA_ENABLED = false;
} catch { ULTRA_ENABLED = false; }

let tryRaydiumRawSwap = null;
try { ({ tryRaydiumRawSwap } = await import('./raydiumSwapRaw.mjs')); } catch {}
let tryMeteoraRawSwap = null;
try { ({ tryMeteoraRawSwap } = await import('./meteoraSwapRaw.mjs')); } catch {}

// Safety / scoring
import { isLikelySellable } from './honeypotCheck.mjs';
import { evaluateMintGateFromDex } from '../ai/mintGate.mjs';

// ===== Quick raw fallback helper (Raydium → Meteora) =====
async function tryRawDexFallback(mint, buyLamports) {
  // Execute raw DEX fallback (now allowed to actually send txs)
  const dryRun = false;
  try {
    const { raydiumRawSwap } = await import('./raydiumSwapRaw.mjs');
    if (typeof raydiumRawSwap === 'function') {
      const r = await raydiumRawSwap({ mint, amountLamports: buyLamports, dryRun });
      if (r && r.txid) return { success: true, via: 'raydium', txid: r.txid };
    }
  } catch {}

  try {
    const { meteoraRawSwap } = await import('./meteoraSwapRaw.mjs');
    if (typeof meteoraRawSwap === 'function') {
      const r2 = await meteoraRawSwap({
        inputMint: 'So11111111111111111111111111111111111111112',
        outputMint: mint,
        amountLamports: buyLamports,
        dryRun,
      });
      if (r2 && r2.txid) return { success: true, via: 'meteora', txid: r2.txid };
    }
  } catch {}

  return { success: false };
}

// === Fallback AMM detector (for Jupiter UI notifications) ===
function detectAmmFromRoute(route) {
  try {
    return (
      route?.routePlan?.[0]?.swapInfo?.amm ||
      route?.market ||
      route?.amm ||
      'Jupiter'
    );
  } catch {
    return 'Jupiter';
  }
}

// Optional trackers (safe no-ops if missing)
let recordAttempt = async () => {};
try { ({ recordAttempt } = await import('./attemptsTracker.mjs')); } catch {}
let recordMissed = async () => {};
try { ({ recordMissed } = await import('./missedTracker.mjs')); } catch { try { ({ recordMissed } = await import('./attemptsTracker.mjs')); } catch {} }
let recordBuy = () => {};
try { ({ recordBuy } = await import('../stores/pnlTracker.mjs')); } catch { try { ({ recordBuy } = await import('./pnlTracker.mjs')); } catch {} }

/* Basic constants & helpers */
const COMMIT = String(process.env.RPC_COMMITMENT ?? process.env.COMMITMENT ?? 'confirmed');
const keypair = getKeypair();

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

// Logging helpers (preserve usage)
function LOG(msg, tag = 'LOG') {
  try {
    const ts = new Date().toISOString();
    const t = String(tag || 'LOG').toUpperCase();
    const out = `${ts} [${t}] ${String(msg)}`;
    console.log(out);
    try { if (typeof log === 'function') log(String(msg), t); } catch {}
  } catch (e) { try { console.log('[LOG_ERROR]', String(e)); } catch {} }
}
function MAJOR_NOTIFY(msgText, html, tag = 'TRADE') {
  LOG(msgText, tag);
  try { if (typeof globalThis.sendTelegramMessage === 'function') globalThis.sendTelegramMessage(String(html)); } catch {}
}

/* ============================== Holdings IO ============================== */
const DATA_DIR = './data';
const HOLDINGS_FILE = path.join(DATA_DIR, 'holdings.json');

function readJsonSafe(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const txt = fs.readFileSync(file, 'utf8');
    if (!txt) return fallback;
    return JSON.parse(txt);
  } catch {
    return fallback;
  }
}
function writeJsonSafe(file, obj) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj, null, 2));
  } catch {}
}

/**
 * updateHoldings replacement:
 * - Writes holdings entries in the canonical shape used by other modules:
 *   {
 *     symbol, balanceRaw, balanceUi, buyPrice, buyTs (timestamp), totalBuySol,
 *     lastTxid, venue, parked (bool), parkedAt (timestamp|null), lastUpdated
 *   }
 *
 * - Calculates balanceUi when qtyUi provided. Leaves null when unknown.
 * - Calculates buyPrice = lastBuySol / balanceUi when possible.
 * - Sets parked=true when balanceUi is finite and below DUST_UI_THRESHOLD.
 *
 * ENV knobs:
 *  HOLDINGS_DUST_THRESHOLD_UI (default 0.000001)
 */
function updateHoldings({ mint, symbol, qtyRaw = null, qtyUi = null, lastBuySol = 0, txid = null, via = null }) {
  try {
    if (!mint) return;
    const DUST_UI_THRESHOLD = Number(process.env.HOLDINGS_DUST_THRESHOLD_UI ?? 0.000001);

    const book = readJsonSafe(HOLDINGS_FILE, {});
    const prev = book[mint] || {};

    // Preserve legacy qty fields but also write canonical balance* fields
    const balanceRaw = (qtyRaw ?? prev.balanceRaw ?? prev.qtyRaw ?? null);
    // Prefer explicit qtyUi; fall back to previous balanceUi if provided
    const balanceUi = (Number.isFinite(Number(qtyUi)) ? Number(qtyUi) : (Number.isFinite(Number(prev.balanceUi)) ? Number(prev.balanceUi) : null));

    // lastBuySol could be cumulative or single buy; here treat as last buy value (SOL)
    const lastBuySolNum = Number(lastBuySol || 0);

    // compute buyPrice if we know balanceUi and lastBuySol
    let buyPrice = prev.buyPrice ?? null;
    if (Number.isFinite(balanceUi) && balanceUi > 0 && lastBuySolNum > 0) {
      buyPrice = Number((lastBuySolNum / balanceUi));
    } else if (prev.buyPrice) {
      buyPrice = prev.buyPrice;
    }

    const nowTs = Date.now();
    const buyTs = prev.buyTs || nowTs;

    // Determine parked (dust) status
    const parked = (Number.isFinite(balanceUi) && Math.abs(balanceUi) > 0 && balanceUi < DUST_UI_THRESHOLD) ? true : (prev.parked === true);

    const next = {
      // compatibility fields
      symbol: symbol || prev.symbol || '',
      // standardized balances
      balanceRaw: balanceRaw ?? null,
      balanceUi: Number.isFinite(Number(balanceUi)) ? Number(balanceUi) : null,
      // pricing / buy metadata
      buyPrice: Number.isFinite(Number(buyPrice)) ? Number(buyPrice) : null,
      lastBuySol: lastBuySolNum,
      totalBuySol: Number(prev.totalBuySol || 0) + lastBuySolNum,
      buyTs: buyTs || nowTs,
      lastTxid: txid || prev.lastTxid || null,
      venue: via || prev.venue || null,
      // parked / dust metadata
      parked: parked === true,
      parkedAt: (parked === true && !prev.parkedAt) ? nowTs : (prev.parkedAt || null),
      // housekeeping
      updatedAt: nowTs,
      // keep legacy aliases (don't remove)
      qtyRaw: balanceRaw ?? prev.qtyRaw ?? null,
      qtyUi: Number.isFinite(Number(balanceUi)) ? Number(balanceUi) : (prev.qtyUi ?? null),
    };

    // If this is a non-dust buy we should clear parked flag if previously parked
    try {
      if (next.parked === false && prev.parked === true) {
        next.parkedAt = null;
      }
    } catch {}

    book[mint] = next;
    writeJsonSafe(HOLDINGS_FILE, book);
  } catch (e) {
    try { LOG(`[updateHoldings] failed: ${String(e?.message||e)}`, 'HOLDINGS'); } catch {}
  }
}

/* ========================== HTML-safe notifies =========================== */
function escapeHtml(s=''){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}
function bold(s){return `<b>${escapeHtml(s)}</b>`}
function code(s){return `<code>${escapeHtml(s)}</code>`}
function link(url,label='solscan'){const u=String(url).replace(/"/g,'%22'); return `<a href="${u}">${escapeHtml(label)}</a>`}
function notify(html){ try{ globalThis.sendTelegramMessage?.(html); }catch{} }

/* ========================= Network hardening ============================= */
const HTTP_TIMEOUT_MS     = Number(process.env.HTTP_TIMEOUT_MS ?? 8000);
const HTTP_RETRIES_ENV    = Number(process.env.HTTP_RETRIES ?? 0);
const MIN_RETRIES_NET     = Number(process.env.MIN_RETRIES_NET ?? 1);
const NET_ERR_COOLDOWN_MS = Number(process.env.NET_ERR_COOLDOWN_MS ?? 7000);
const RETRY_5XX           = String(process.env.RETRY_5XX ?? 'true') === 'true';

const sleep = (ms)=>new Promise(r=>setTimeout(r,ms));
const jitter=(ms)=>{const j=Math.floor(ms*0.2*Math.random()); return ms+(Math.random()<0.5?-j:j)}
const isTransientNetMessage=(msg='')=>{
  const s=String(msg).toLowerCase();
  return s.includes('fetch failed')||s.includes('network error')||s.includes('socket hang up')||
         s.includes('timeout')||s.includes('timed out')||s.includes('econnreset')||
         s.includes('etimedout')||s.includes('eai_again')||s.includes('enotfound')||s.includes('temporary failure');
}
const shouldRetryStatus=(st)=>{ if(!Number.isFinite(st))return false; if(st===408||st===425||st===429) return true; return st>=500&&st<=599?RETRY_5XX:false; };
async function safeJFetch(url, opts={}) {
  const retries = Math.max(MIN_RETRIES_NET, Number(opts.retries ?? HTTP_RETRIES_ENV));
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : HTTP_TIMEOUT_MS;
  try { return await jFetch(url, { ...opts, retries, timeoutMs }); }
  catch(e){ const m=String(e?.message||e||''); if (isTransientNetMessage(m)) throw new Error(`NET_TRANSIENT:${m}`); throw e; }
}

/* ============================ ENV-knobs for retry logic ===================== */
const RETRY_BASE_MS     = Number(process.env.MINT_RETRY_BASE_MS     ?? 2000);
const RETRY_MULT        = Number(process.env.MINT_RETRY_BACKOFF_MULT  ?? 1.5);
const RETRY_JITTER_PCT  = Number(process.env.MINT_RETRY_JITTER_PCT    ?? 0.25);
const RETRY_MAX_ATTEMPTS= Number(process.env.MINT_RETRY_MAX_ATTEMPTS  ?? 3);

/* ============================ Compat helpers ================================ */
function mockTxid(){ return `MOCK${Math.random().toString(16).slice(2,12)}`; }
function prettyLamports(l){ try { return `${(Number(l)/1e9).toFixed(6)}`; } catch { return String(l); } }
function isDryRunEnv(){
  const fr = String(process.env.FORCE_REAL ?? 'false').toLowerCase() === 'true';
  const dr = String(process.env.DRY_RUN ?? 'false').toLowerCase() === 'true';
  // FORCE_REAL wins → DRY_RUN disabled
  if (fr) return false;
  return dr;
}
function resolveMint(mintLike){
  if (!mintLike) return null;
  if (typeof mintLike === 'string') return mintLike;
  if (mintLike?.toString) return String(mintLike);
  return null;
}

// PLACEHOLDER: pickFirstRoute, detectAmmFromRoute, SLIPPAGE_BPS_BASE, etc.
// These are expected to exist in your codebase; implement minimal fallbacks if missing.
// Unified slippage handling — Option B (env → env fallback → 900)
const SLIPPAGE_BPS_BASE = Number(
  process.env.SLIPPAGE_BPS ??
  process.env.SLIPPAGE_BPS_BASE ??
  900
);
 // e.g., 2.00%
const BUY_LAMPORTS_DEF = Math.round((Number(process.env.BUY_DEFAULT_SOL ?? 0.01) || 0.01) * 1e9);
const MAX_PRICE_IMPACT_PCT = Number(process.env.MAX_PRICE_IMPACT_PCT ?? Number(process.env.MAX_PRICE_IMPACT_PCT ?? 15));
const BROADCAST_FANOUT = Number(process.env.BROADCAST_FANOUT ?? 3);
const JUP_ALLOWED = String(process.env.JUP_ENABLED ?? 'true') === 'true';
const JUP_SHARED_ACCOUNTS = String(process.env.JUP_SHARED_ACCOUNTS ?? 'false') === 'true';
const JUP_CU_WINS = String(process.env.JUP_CU_WINS ?? 'false') === 'true';
const JUP_CU_PRICE_ULO = Number(process.env.JUP_CU_PRICE_ULO ?? 0);
const JUP_ALLOWED_DIRECT_DEFAULT = String(process.env.JUP_ANY_DIRECT ?? 'true') === 'true';
const JUP_MAX_ACCOUNTS = Number(process.env.JUP_MAX_ACCOUNTS ?? 64);
const METEORA_ENABLED = String(process.env.METEORA_ENABLED ?? 'false') === 'true';
const RAYDIUM_ENABLED = String(process.env.RAYDIUM_ENABLED ?? 'false') === 'true';
const ONE_SHOT_RAYDIUM_ON_NO_LP = String(process.env.ONE_SHOT_RAYDIUM_ON_NO_LP ?? 'false') === 'true';
const NO_LP_THRESHOLD_SOL = Number(process.env.NO_LP_THRESHOLD_SOL ?? 0.05);
const MOMENTUM_ENABLED = String(process.env.MOMENTUM_ENABLED ?? 'false') === 'true';
const MOMENTUM_REQUIRE_WSOL_OR_USDC = String(process.env.MOMENTUM_REQUIRE_WSOL_OR_USDC ?? 'false') === 'true';
const MOMENTUM_MIN_TXNS_M5 = Number(process.env.MOMENTUM_MIN_TXNS_M5 ?? 1);
const MOMENTUM_MIN_BUY_RATIO = Number(process.env.MOMENTUM_MIN_BUY_RATIO ?? 1);
const MOMENTUM_MIN_VOL5M_USD = Number(process.env.MOMENTUM_MIN_VOL5M_USD ?? 0);
const MOMENTUM_MIN_PRICE_M5 = Number(process.env.MOMENTUM_MIN_PRICE_M5 ?? -9999);
const MOMENTUM_MAX_AGE_MIN = Number(process.env.MOMENTUM_MAX_AGE_MIN ?? 999999);
const MOMENTUM_SOFT = String(process.env.MOMENTUM_SOFT ?? 'false') === 'true';
const MOMENTUM_FORCE_PASS = String(process.env.MOMENTUM_FORCE_PASS ?? 'false') === 'true';
const MINT_GATE_REQUIRED = String(process.env.MINT_GATE_REQUIRED ?? 'false') === 'true';
const FORCE_IGNORE_SELLABILITY = String(process.env.FORCE_IGNORE_SELLABILITY ?? 'false') === 'true';
const STRICT_SELLABILITY = String(process.env.STRICT_SELLABILITY ?? 'false') === 'true';
const PUMP_ON_JUP_ENABLED = String(process.env.PUMP_ON_JUP_ENABLED ?? 'false') === 'true';
const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS ?? 3);
const RETRY_DELAY_MS = Number(process.env.RETRY_DELAY_MS ?? 1000);
const COOLDOWN_NO_ROUTE_MS = Number(process.env.COOLDOWN_NO_ROUTE_MS ?? 20_000);
const COOLDOWN_NOT_TRADABLE_MS = Number(process.env.COOLDOWN_NOT_TRADABLE_MS ?? 60_000);
const COOLDOWN_RAYDIUM_FAIL_MS = Number(process.env.COOLDOWN_RAYDIUM_FAIL_MS ?? 30_000);
const COOLDOWN_NET_MIN_MS = Number(process.env.COOLDOWN_NET_MIN_MS ?? 10_000);

/* ============================ Argument Normalizer & amount helpers ============================ */
function normalizeAmountLamports(raw){
  if (raw == null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const v = Math.round(n);
  return v > 0 ? v : null;
}
function parseSolToLamports(x){
  if (x == null) return null;
  const n = Number(x);
  if (!Number.isFinite(n)) return null;
  const v = Math.round(n * 1e9);
  return v > 0 ? v : null;
}
function pickEffAmountLamports(opts){
  return (
    normalizeAmountLamports(opts.amountLamports) ??
    parseSolToLamports(opts.amountSol) ??
    normalizeAmountLamports(opts.amount) ??
    normalizeAmountLamports(opts.lamports) ??
    parseSolToLamports(opts.sol) ??
    normalizeAmountLamports(opts.buyLamports) ??
    parseSolToLamports(opts.buySol) ??
    null
  );
}
function normalizeArgs(arg1, arg2) {
  if (!arg1) return { mintLike: null, opts: {} };
  if (typeof arg1 === 'string') {
    const mintLike = arg1;
    if (typeof arg2 === 'object' && arg2 !== null) return { mintLike, opts: arg2 };
    const amountSol = Number(arg2) || 0;
    return { mintLike, opts: { amountSol } };
  }
  if (typeof arg1 === 'object') {
    const o = arg1 || {};
    const mintLike =
      o.mint || o.mintOrSymbol || o.symbol || o.tokenMint || o.address || null;
    const amountSol =
      Number(
        o.amountSol ??
        o.sol ??
        o.amount ??
        (o.amountLamports ? o.amountLamports / 1e9 : undefined) ??
        (o.lamports ? o.lamports / 1e9 : undefined) ??
        o.buySol
      ) || 0;
    return { mintLike, opts: { ...o, amountSol } };
  }
  return { mintLike: null, opts: {} };
}

/* ============================ Retry logging (mintDebug) ============================ */
const MINT_DEBUG_LOG = path.join(process.cwd(), 'data', 'mintDebug.log');

function appendMintDebugLine(line) {
  try {
    if (!fs.existsSync(path.dirname(MINT_DEBUG_LOG))) fs.mkdirSync(path.dirname(MINT_DEBUG_LOG), { recursive: true });
    fs.appendFileSync(MINT_DEBUG_LOG, line + '\n', { encoding: 'utf8' });
  } catch (err) {
    console.error('[mintRetry] failed to write mintDebug log', err && err.message);
  }
}

async function scheduleMintRetry(opts = {}, attempt = 1) {
  const mint = opts.mint || opts.tokenMint || null;
  if (!mint) {
    appendMintDebugLine(`[retry-skip] ${new Date().toISOString()} mint=<no-mint> attempt=${attempt}`);
    return false;
  }
  if (attempt > RETRY_MAX_ATTEMPTS) {
    appendMintDebugLine(`[retry-maxed] ${new Date().toISOString()} mint=${mint} attempts=${attempt}`);
    return false;
  }
  try {
    if (typeof isMintCooling === 'function' && (await isMintCooling(mint))) {
      appendMintDebugLine(`[retry-skip] ${new Date().toISOString()} mint=${mint} reason=isMintCooling`);
      return false;
    }
  } catch {}
  const base = RETRY_BASE_MS * Math.pow(RETRY_MULT, (attempt - 1));
  const jitterAmt = Math.floor(base * RETRY_JITTER_PCT);
  const delayMs = Math.min(base + (Math.random() * jitterAmt * (Math.random() < 0.5 ? -1 : 1)), base + jitterAmt);
  try { if (typeof reportMintBackoff === 'function') reportMintBackoff(mint, 'RETRY_ROUTE_NOT_READY', delayMs); } catch {}
  const line = `[retry] ${new Date().toISOString()} mint=${mint} attempt=${attempt}/${RETRY_MAX_ATTEMPTS} delayMs=${Math.round(delayMs)}`;
  appendMintDebugLine(line);
  setTimeout(() => {
    process.emit('sniper:retryMint', { opts, attempt: attempt + 1 });
  }, delayMs);
  return true;
}

/* ============================= Jupiter helpers ============================ */
// pickFirstRoute + detectAmmFromRoute are expected to exist in jup helper modules.
// Provide safe fallbacks to avoid runtime throw if missing.
function pickFirstRoute(json){ try { if (!json) return null; if (Array.isArray(json) && json.length>0) return json[0]; if (json?.data) return json.data[0] ?? null; return json; } catch { return null; } }

//
// NEW: Jupiter API key rotation helper and restricted-debug logging
//
//function makeHeadersWithMaybeOverride(overrideKey) {
//  try {
//    if (typeof overrideKey === 'object' && overrideKey !== null) {
//      // object passed in — treat as headers override directly
//      return overrideKey;
//    } else if (typeof overrideKey === 'string' && overrideKey.trim()) {
//      // string passed in — treat as key override
//      const h = { 'content-type': 'application/json', 'x-api-key': overrideKey.trim() };
//      return h;
//    }
//  } catch {}
//  const h = { 'content-type': 'application/json' };
//  const key = overrideKey || getActiveJupKey() || process.env.JUP_API_KEY;
//  if (key) h['x-api-key'] = key;
//  return h;
//}

/* ========================= Restricted-bypass helpers (NEW) =========================
   Avoid repeated restricted-only retries for the same mint by counting failures and
   bypassing restricted-first attempts for a cooldown window once threshold is reached.
   Config:
     RESTRICTED_BYPASS_THRESHOLD (default 3)
     RESTRICTED_BYPASS_COOLDOWN_MS (default 60000)
*/
const RESTRICTED_BYPASS_THRESHOLD = Number(process.env.RESTRICTED_BYPASS_THRESHOLD ?? 3);
const RESTRICTED_BYPASS_COOLDOWN_MS = Number(process.env.RESTRICTED_BYPASS_COOLDOWN_MS ?? 60000);
globalThis.__jupRestrictedFailCounts = globalThis.__jupRestrictedFailCounts || new Map();

function incrRestrictedFail(mint) {
  try {
    const now = Date.now();
    const prev = globalThis.__jupRestrictedFailCounts.get(mint) || { count: 0, ts: now };
    const next = { count: (prev.count || 0) + 1, ts: now };
    globalThis.__jupRestrictedFailCounts.set(mint, next);
    LOG(`[jupQuote] restricted-fail increment mint=${mint} count=${next.count}`, 'JUP-RESTRICT');
    return next.count;
  } catch (e) { return 0; }
}
function resetRestrictedFail(mint) {
  try {
    globalThis.__jupRestrictedFailCounts.delete(mint);
  } catch (e) {}
}
function shouldBypassRestricted(mint) {
  try {
    const entry = globalThis.__jupRestrictedFailCounts.get(mint);
    if (!entry) return false;
    const age = Date.now() - (entry.ts || 0);
    if (entry.count >= RESTRICTED_BYPASS_THRESHOLD && age <= RESTRICTED_BYPASS_COOLDOWN_MS) {
      return true;
    }
    if (age > RESTRICTED_BYPASS_COOLDOWN_MS) {
      // cooldown expired — reset
      globalThis.__jupRestrictedFailCounts.delete(mint);
      return false;
    }
    return false;
  } catch (e) { return false; }
}
// ========================= end restricted-bypass helpers =========================

//
// NEW: Replaced jupQuote with improved fast-fallback + 401 rotation + body-level-401 detection
//
async function jupQuote({ inMint, outMint, amount, slippageBps = SLIPPAGE_BPS_BASE, onlyDexes, direct = false }) {
  if (!JUP_ALLOWED) return null;

  const onlyDexesMapped = onlyDexes ? (mapOnlyDexesV6(onlyDexes) || onlyDexes) : undefined;

  // Build quote URL helper
  const build = (opts = {}) => buildQuoteUrl({
    inputMint: inMint,
    outputMint: outMint,
    amount,
    slippageBps,
    swapMode: 'ExactIn',
    asLegacyTransaction: false,
    onlyDirectRoutes: !!opts.onlyDirectRoutes,
    restrictIntermediateTokens: !!opts.restrictIntermediateTokens,
    onlyDexes: opts.onlyDexes,
    maxAccounts: JUP_MAX_ACCOUNTS,
  });

  // conservative fetch wrapper — returns { transientError:true, err } on transient network errors
  async function doFetch(url, { retries = Math.max(1, MIN_RETRIES_NET), timeoutMs = Math.max(HTTP_TIMEOUT_MS, 8000), overrideKey } = {}) {
    try {
      return await withJupQuotaForMint(outMint, () =>
        safeJFetch(url, {
          timeoutMs,
          retries,
          on429: jup429Hook,
          headers: buildJupHeaders(overrideKey),
          domain: 'JUPITER',
          tag: 'JUPITER',
        })
      );
    } catch (e) {
      const msg = String(e?.message || e || '');
      if (msg.startsWith('NET_TRANSIENT') || isTransientNetMessage(msg)) {
        return { transientError: true, err: e };
      }
      throw e;
    }
  }

  const wantRestricted = !!onlyDexesMapped || direct === true;

  // If this mint has many recent restricted failures, bypass restricted-first path to avoid loops
  if (wantRestricted && shouldBypassRestricted(outMint)) {
    LOG(`[jupQuote] bypassing restricted-first for mint=${outMint} due to recent failures`, 'JUP-RESTRICT-BYPASS');
    const unrestrictedUrl = build({ onlyDirectRoutes: false, restrictIntermediateTokens: false, onlyDexes: undefined });
    let r2 = await doFetch(unrestrictedUrl, { retries: Math.max(1, MIN_RETRIES_NET), timeoutMs: Math.max(HTTP_TIMEOUT_MS, 8000) }).catch(e => ({ err: e }));
    if (r2?.transientError) {
      const alt = await jupClientQuoteV6({
        inputMint: inMint,
        outputMint: outMint,
        amountLamports: amount,
        slippageBps,
        onlyDexes: undefined,
        asLegacyTransaction: false,
      }).catch(() => null);
      return pickFirstRoute(alt);
    }
    if (!r2 || !r2.ok) return null;
    const json2 = await r2.json().catch(() => null);
    resetRestrictedFail(outMint);
    return pickFirstRoute(json2);
  }

  // helper to inspect body for JSON-level unauthorized (some JUP endpoints return JSON {code:401,...} with HTTP 200)
  async function detectBodyUnauthorized(res) {
    try {
      if (!res) return false;
      const txt = await (typeof res.text === 'function' ? res.text().catch(() => '') : Promise.resolve(''));
      try {
        const j = JSON.parse(txt || '{}');
        if (j && (j.code === 401 || (typeof j.message === 'string' && /unauthoriz/i.test(j.message)))) return { unauthorized: true, snippet: txt };
      } catch {}
      if (/unauthoriz/i.test(String(txt))) return { unauthorized: true, snippet: (txt || '').slice(0, 400) };
      return { unauthorized: false, snippet: (txt || '').slice(0, 400) };
    } catch (e) { return { unauthorized: false, snippet: '' }; }
  }

  // Try restricted-first path if requested
  if (wantRestricted) {
    const restrictedUrl = build({ onlyDirectRoutes: true, restrictIntermediateTokens: true, onlyDexes: onlyDexesMapped });

    // do one restricted attempt with current key
    let resWrap = await doFetch(restrictedUrl, { retries: 1, timeoutMs: Math.max(HTTP_TIMEOUT_MS, 5000) }).catch(e => ({ err: e }));

    // 🔥 PATCH: skip all slow retries if restricted/parse errors hit — instant unrestricted fallback
    if (resWrap?.err && /restricted|parse/i.test(String(resWrap.err?.message || resWrap.err))) {
      LOG(`[AUTO_BUY] [Meteora] ⚡ restricted route blocked — skipping delay and falling back immediately`, 'BUY');

      // Immediate unrestricted Jupiter fetch
      const unrestrictedUrl = build({ onlyDirectRoutes: false, restrictIntermediateTokens: false, onlyDexes: undefined });
      let res2 = await doFetch(unrestrictedUrl, { retries: 1, timeoutMs: 6000 }).catch(e => ({ err: e }));

      if (res2?.ok) {
        const json2 = await res2.json().catch(() => null);
        resetRestrictedFail(outMint);
        return pickFirstRoute(json2);
      }

      // As an extra attempt, try Ultra-key override (fast) before falling back to client lib
      const ultraKey = getUltraKey();
      if (ultraKey) {
        try {
          const resUltra = await doFetch(unrestrictedUrl, { retries: 1, timeoutMs: 6000, overrideKey: ultraKey }).catch(e=>({ err:e }));
          if (resUltra?.ok) {
            const j = await resUltra.json().catch(()=>null);
            resetRestrictedFail(outMint);
            LOG(`[jupQuote] Ultra-key fallback succeeded (restricted-first->unrestricted) for ${outMint}`, 'JUP-ULTRA-FB');
            return pickFirstRoute(j);
          } else {
            LOG(`[jupQuote] Ultra-key fallback also failed (restricted-first->unrestricted) for ${outMint}`, 'JUP-ULTRA-FB');
          }
        } catch (e) { LOG(`[jupQuote] Ultra-key attempt failed ${String(e?.message||e)}`, 'JUP-ULTRA-FB'); }
      }

      // fallback further to client library quote
      const alt = await jupClientQuoteV6({
        inputMint: inMint,
        outputMint: outMint,
        amountLamports: amount,
        slippageBps,
        onlyDexes: undefined,
        asLegacyTransaction: false,
      }).catch(() => null);

      if (!alt) incrRestrictedFail(outMint);
      else resetRestrictedFail(outMint);
      return pickFirstRoute(alt);
    }

    // If transient network fallback, try client library quote
    if (resWrap?.transientError) {
      const alt = await jupClientQuoteV6({
        inputMint: inMint,
        outputMint: outMint,
        amountLamports: amount,
        slippageBps,
        onlyDexes: onlyDexesMapped,
        asLegacyTransaction: false,
      }).catch(() => null);
      if (!alt) incrRestrictedFail(outMint);
      else resetRestrictedFail(outMint);
      return pickFirstRoute(alt);
    }

    // If fetch returned an actual response-like object
    const res = resWrap && resWrap.ok !== undefined ? resWrap : (resWrap.err ? null : resWrap);

    // If no response or non-ok, parse body if present and handle common cases below
    if (!res || !res.ok) {
      // If we have a response object with text, inspect body for JSON-401 even when status!=401
      if (res && typeof res.text === 'function') {
        const bodyCheck = await detectBodyUnauthorized(res).catch(()=>({ unauthorized:false, snippet:'' }));
        if (bodyCheck.unauthorized) {
          LOG(
          `[jupQuote] restricted-body-401 detected for mint=${outMint} key=${
            (typeof getActiveJupKey === 'function' ? getActiveJupKey() : process.env.JUP_API_KEY)
          } snippet=${String(bodyCheck.snippet).slice(0,200)}`,
          'JUP-401'
      );
          saveRestrictedDebugOut(outMint, bodyCheck.snippet);
          // rotate key and retry restricted
          const oldKey = getActiveJupKey();
          const newKey = rotateJupKey();
          if (newKey && newKey !== oldKey) {
            LOG(`[jupQuote] rotating JUP key and retrying restricted quote for ${outMint}`, 'JUP-KEY-ROT');
            const res2 = await doFetch(restrictedUrl, { retries: 1, timeoutMs: Math.max(HTTP_TIMEOUT_MS, 5000), overrideKey: newKey }).catch(e=>({ err:e }));
            if (res2?.transientError) {
              const alt = await jupClientQuoteV6({
                inputMint: inMint,
                outputMint: outMint,
                amountLamports: amount,
                slippageBps,
                onlyDexes: onlyDexesMapped,
                asLegacyTransaction: false,
              }).catch(()=>null);
              if (!alt) incrRestrictedFail(outMint);
              else resetRestrictedFail(outMint);
              return pickFirstRoute(alt);
            }
            if (res2 && res2.ok) {
              const json2 = await res2.json().catch(()=>null);
              resetRestrictedFail(outMint);
              return pickFirstRoute(json2);
            }
            try {
              const text2 = await (res2 && typeof res2.text === 'function' ? res2.text().catch(()=>'<no-body>') : Promise.resolve('<no-body>'));
              saveRestrictedDebugOut(outMint, `rotated:${String(text2).slice(0,400)}`);
              LOG(`[jupQuote] rotated restricted attempt failed status=${res2?.status}`, 'JUP-KEY-ROT');
            } catch {}
          } else {
            LOG(`[jupQuote] 401 body but no alternate keys to rotate`, 'JUP-KEY-ROT');
          }

          // Try Ultra-key once if rotation didn't help
          const ultraKey2 = getUltraKey();
          if (ultraKey2) {
            try {
              const resUltra2 = await doFetch(restrictedUrl, { retries: 1, timeoutMs: Math.max(HTTP_TIMEOUT_MS, 5000), overrideKey: ultraKey2 }).catch(e=>({ err:e }));
              if (resUltra2?.ok) {
                const jsonUltra = await resUltra2.json().catch(()=>null);
                resetRestrictedFail(outMint);
                LOG(`[jupQuote] Ultra-key succeeded for restricted retry on ${outMint}`, 'JUP-ULTRA-ROT');
                return pickFirstRoute(jsonUltra);
              } else {
                LOG(`[jupQuote] Ultra-key failed for restricted retry on ${outMint}`, 'JUP-ULTRA-ROT');
              }
            } catch (e) { LOG(`[jupQuote] Ultra-key attempt threw ${String(e?.message||e)}`, 'JUP-ULTRA-ROT'); }
          }

          // register a restricted failure and fall through to unrestricted attempt below
          incrRestrictedFail(outMint);
        }
      }

      // At this point, we either had no response, response not ok, or rotated retry failed — inspect and fallback to unrestricted
      try {
        const status = res && res.status ? res.status : 'ERR';
        const txt = res && typeof res.text === 'function' ? await res.text().catch(()=>'') : (resWrap && resWrap.err ? String(resWrap.err).slice(0,200) : '');
        LOG(`[jupQuote] restricted(${onlyDexes || 'restricted'}) status=${status} text=${String(txt).slice(0,200)}`, 'JUP-DBG');
        saveRestrictedDebugOut(outMint, String(txt).slice(0,400));

        if ((status === 400 || status === 404) && /no[_ ]route|no_routes_found|could_not_find_any_route/i.test(txt)) {
          reportNoRoute(outMint, COOLDOWN_NO_ROUTE_MS);
        }
        if ((status === 400 || status === 404) && /not[_ ]tradable|not tradable yet|route not ready/i.test(txt)) {
          await scheduleMintRetry({ mint: outMint, amountLamports: amount, source:'jupiter-quote-restricted' }, 1);
        }
        if (status === 429) report429(15000);
      } catch(e){}

      // immediate unrestricted attempt
      const unrestrictedUrl = build({ onlyDirectRoutes: false, restrictIntermediateTokens: false, onlyDexes: undefined });
      // First try normal key
      let r2 = await doFetch(unrestrictedUrl, { retries: Math.max(1, MIN_RETRIES_NET), timeoutMs: Math.max(HTTP_TIMEOUT_MS, 8000) }).catch(e=>({ err:e }));
      if (r2?.transientError) {
        const alt = await jupClientQuoteV6({
          inputMint: inMint,
          outputMint: outMint,
          amountLamports: amount,
          slippageBps,
          onlyDexes: undefined,
          asLegacyTransaction: false,
        }).catch(()=>null);
        if (!alt) incrRestrictedFail(outMint);
        else resetRestrictedFail(outMint);
        return pickFirstRoute(alt);
      }
      // If normal unrestricted failed, attempt Ultra-key override BEFORE client library fallback
      if (!r2 || !r2.ok) {
  const ultraKey = getUltraKey?.();
  if (ultraKey) {
    const resUltra = await doFetch(url, { retries: 1, timeoutMs: 8000, overrideKey: ultraKey }).catch(e => ({ err: e }));
    if (resUltra?.ok) {
      LOG(`[jupQuote] Ultra-key override succeeded for ${outMint}`, 'JUP-ULTRA');
      return pickFirstRoute(await resUltra.json().catch(() => null));
    }
  }

        const ultraKey3 = getUltraKey();
        if (ultraKey3) {
          try {
            const rUltra = await doFetch(unrestrictedUrl, { retries: 1, timeoutMs: Math.max(HTTP_TIMEOUT_MS, 8000), overrideKey: ultraKey3 }).catch(e=>({ err:e }));
            if (rUltra?.ok) {
              const j = await rUltra.json().catch(()=>null);
              resetRestrictedFail(outMint);
              LOG(`[jupQuote] Ultra-key unrestricted fallback succeeded for ${outMint}`, 'JUP-ULTRA-FB-2');
              return pickFirstRoute(j);
            } else {
              LOG(`[jupQuote] Ultra-key unrestricted fallback failed for ${outMint}`, 'JUP-ULTRA-FB-2');
            }
          } catch (e) { LOG(`[jupQuote] Ultra-key unrestricted attempt error ${String(e?.message||e)}`, 'JUP-ULTRA-FB-2'); }
        }
        // finally fallback to client library
        const alt2 = await jupClientQuoteV6({
          inputMint: inMint,
          outputMint: outMint,
          amountLamports: amount,
          slippageBps,
          onlyDexes: undefined,
          asLegacyTransaction: false,
        }).catch(()=>null);
        if (!alt2) incrRestrictedFail(outMint);
        else resetRestrictedFail(outMint);
        return pickFirstRoute(alt2);
      }
      const json2 = await r2.json().catch(()=>null);
      // success -> reset restricted fail counter
      resetRestrictedFail(outMint);
      return pickFirstRoute(json2);
    }

    // res is OK — but might be JSON with embedded {code:401,message:"Unauthorized"} — detect this
    try {
      // we need the raw text to check body-level errors; clone by reading text
      const txt = await (typeof res.text === 'function' ? res.text().catch(()=>'') : Promise.resolve(''));
      // try parse JSON
      let j = null;
      try { j = JSON.parse(txt || '{}'); } catch {}
      if (j && (j.code === 401 || (typeof j.message === 'string' && /unauthoriz/i.test(j.message)))) {
        LOG(`[jupQuote] restricted JSON-body-401 detected for mint=${outMint} key=${getActiveJupKey?.()} body=${String(txt).slice(0,200)}`, 'JUP-401');
        saveRestrictedDebugOut(outMint, String(txt).slice(0,400));
        // rotate key and retry restricted once
        const oldKey = getActiveJupKey();
        const newKey = rotateJupKey();
        if (newKey && newKey !== oldKey) {
          LOG(`[jupQuote] rotating JUP key and retrying restricted quote for ${outMint}`, 'JUP-KEY-ROT');
          const res2 = await doFetch(restrictedUrl, { retries: 1, timeoutMs: Math.max(HTTP_TIMEOUT_MS, 5000), overrideKey: newKey }).catch(e=>({ err:e }));
          if (res2?.transientError) {
            const alt = await jupClientQuoteV6({
              inputMint: inMint,
              outputMint: outMint,
              amountLamports: amount,
              slippageBps,
              onlyDexes: onlyDexesMapped,
              asLegacyTransaction: false,
            }).catch(()=>null);
            if (!alt) incrRestrictedFail(outMint);
            else resetRestrictedFail(outMint);
            return pickFirstRoute(alt);
          }
          if (res2 && res2.ok) {
            const json2 = await res2.json().catch(()=>null);
            resetRestrictedFail(outMint);
            return pickFirstRoute(json2);
          }
          try {
            const text2 = await (res2 && typeof res2.text === 'function' ? res2.text().catch(()=>'<no-body>') : Promise.resolve('<no-body>'));
            saveRestrictedDebugOut(outMint, `rotated:${String(text2).slice(0,400)}`);
            LOG(`[jupQuote] rotated restricted attempt failed status=${res2?.status}`, 'JUP-KEY-ROT');
          } catch {}
        } else {
          LOG(`[jupQuote] 401 JSON body but no alternate keys to rotate`, 'JUP-KEY-ROT');
        }

        // Try Ultra-key once if rotation didn't help
        const ultraKey4 = getUltraKey();
        if (ultraKey4) {
          try {
            const resUltra3 = await doFetch(restrictedUrl, { retries: 1, timeoutMs: Math.max(HTTP_TIMEOUT_MS, 5000), overrideKey: ultraKey4 }).catch(e=>({ err:e }));
            if (resUltra3?.ok) {
              const jsonUltra3 = await resUltra3.json().catch(()=>null);
              resetRestrictedFail(outMint);
              LOG(`[jupQuote] Ultra-key succeeded for restricted rotation on ${outMint}`, 'JUP-ULTRA-ROT');
              return pickFirstRoute(jsonUltra3);
            } else {
              LOG(`[jupQuote] Ultra-key failed for restricted rotation on ${outMint}`, 'JUP-ULTRA-ROT');
            }
          } catch (e) { LOG(`[jupQuote] Ultra-key rotation attempt threw ${String(e?.message||e)}`, 'JUP-ULTRA-ROT'); }
        }

        // register restricted failure and fallback to unrestricted
        incrRestrictedFail(outMint);
        const unrestrictedUrl = build({ onlyDirectRoutes: false, restrictIntermediateTokens: false, onlyDexes: undefined });
        let r2 = await doFetch(unrestrictedUrl, { retries: Math.max(1, MIN_RETRIES_NET), timeoutMs: Math.max(HTTP_TIMEOUT_MS, 8000) }).catch(e=>({ err:e }));
        if (r2?.transientError) {
          const alt = await jupClientQuoteV6({
            inputMint: inMint,
            outputMint: outMint,
            amountLamports: amount,
            slippageBps,
            onlyDexes: undefined,
            asLegacyTransaction: false,
          }).catch(()=>null);
          if (!alt) incrRestrictedFail(outMint);
          else resetRestrictedFail(outMint);
          return pickFirstRoute(alt);
        }
        if (!r2 || !r2.ok) {
  const ultraKey = getUltraKey?.();
  if (ultraKey) {
    const resUltra = await doFetch(url, { retries: 1, timeoutMs: 8000, overrideKey: ultraKey }).catch(e => ({ err: e }));
    if (resUltra?.ok) {
      LOG(`[jupQuote] Ultra-key override succeeded for ${outMint}`, 'JUP-ULTRA');
      return pickFirstRoute(await resUltra.json().catch(() => null));
    }
  }
 incrRestrictedFail(outMint); return null; }
        const json2 = await r2.json().catch(()=>null);
        resetRestrictedFail(outMint);
        return pickFirstRoute(json2);
      }
      // otherwise parse as usual
      const json = j || (txt ? JSON.parse(txt) : null);
      // success -> reset restricted fail counter
      resetRestrictedFail(outMint);
      return pickFirstRoute(json);
    } catch (e) {
      // if parsing failed, fallback to client quote
      const alt = await jupClientQuoteV6({
        inputMint: inMint,
        outputMint: outMint,
        amountLamports: amount,
        slippageBps,
        onlyDexes: onlyDexesMapped,
        asLegacyTransaction: false,
      }).catch(()=>null);
      if (!alt) incrRestrictedFail(outMint);
      else resetRestrictedFail(outMint);
      return pickFirstRoute(alt);
    }
  }

  // Not restricted path — normal quote
  const url = build({ onlyDirectRoutes: direct, restrictIntermediateTokens: direct, onlyDexes: onlyDexesMapped });
  try {
    const res = await doFetch(url, { retries: Math.max(1, MIN_RETRIES_NET), timeoutMs: Math.max(HTTP_TIMEOUT_MS, 8000) });
    if (!res || !res.ok) {
      if (res && res.status === 429) report429(15000);
      if (res && (res.status === 400 || res.status === 404)) {
        const txt = await res.text().catch(()=>'');
        if (/no[_ ]route|no_routes_found|could_not_find_any_route/i.test(txt)) {
          // Before giving up, try Ultra-key once as a rapid fallback
          const ultraKey = getUltraKey();
          if (ultraKey) {
            try {
              const resU = await doFetch(url, { retries: 1, timeoutMs: Math.max(HTTP_TIMEOUT_MS, 8000), overrideKey: ultraKey }).catch(e=>({ err:e }));
              if (resU && resU.ok) {
                const j = await resU.json().catch(()=>null);
                LOG(`[jupQuote] Ultra-key fallback for no-route succeeded for ${outMint}`, 'JUP-ULTRA-FB-NR');
                resetRestrictedFail(outMint);
                return pickFirstRoute(j);
              } else {
                LOG(`[jupQuote] Ultra-key fallback for no-route failed for ${outMint}`, 'JUP-ULTRA-FB-NR');
              }
            } catch (e) { LOG(`[jupQuote] Ultra-key no-route attempt error ${String(e?.message||e)}`, 'JUP-ULTRA-FB-NR'); }
          }
          reportNoRoute(outMint, COOLDOWN_NO_ROUTE_MS); return null;
        }
        if (/not[_ ]tradable|not tradable yet|route not ready/i.test(txt)) { await scheduleMintRetry({ mint: outMint, amountLamports: amount, source:'jupiter-quote' }, 1); return null; }
      }
      return null;
    }
    const json = await res.json().catch(()=>null);
    // 🩵 PATCH: Log and audit empty quote output (no route)
    if (!json?.data?.length) {
      console.warn(
        `[JUP-QUOTE][EMPTY] No route for ${outMint}. amount=${amount/1e9} SOL | url=${url}`
      );
      try {
        await audit({
          type: "warn",
          mint: outMint,
          msg: "Empty quote output",
          context: { amountSol: amount/1e9, url }
        });
      } catch {}
    }
    // detect body-level unauthorized here as well (safety)
    try {
      if (json && (json.code === 401 || (typeof json.message === 'string' && /unauthoriz/i.test(json.message)))) {
        LOG(`[jupQuote] unrestricted JSON-body-401 detected for mint=${outMint} key=${getActiveJupKey?.()} snippet=${String(json?.message||'').slice(0,120)}`, 'JUP-401');
        saveRestrictedDebugOut(outMint, String(json?.message||'').slice(0,400));
        // rotate & retry once using unrestricted url
        const oldKey = getActiveJupKey();
        const newKey = rotateJupKey();
        if (newKey && newKey !== oldKey) {
          const r2 = await doFetch(url, { retries: 1, timeoutMs: Math.max(HTTP_TIMEOUT_MS, 8000), overrideKey: newKey }).catch(e=>({ err:e }));
          if (r2?.transientError) {
            const alt = await jupClientQuoteV6({
              inputMint: inMint,
              outputMint: outMint,
              amountLamports: amount,
              slippageBps,
              onlyDexes: undefined,
              asLegacyTransaction: false,
            }).catch(()=>null);
            if (!alt) incrRestrictedFail(outMint);
            else resetRestrictedFail(outMint);
            return pickFirstRoute(alt);
          }
          if (!r2 || !r2.ok) {
  const ultraKey = getUltraKey?.();
  if (ultraKey) {
    const resUltra = await doFetch(url, { retries: 1, timeoutMs: 8000, overrideKey: ultraKey }).catch(e => ({ err: e }));
    if (resUltra?.ok) {
      LOG(`[jupQuote] Ultra-key override succeeded for ${outMint}`, 'JUP-ULTRA');
      return pickFirstRoute(await resUltra.json().catch(() => null));
    }
  }
 incrRestrictedFail(outMint); return null; }
          const j2 = await r2.json().catch(()=>null);
          resetRestrictedFail(outMint);
          return pickFirstRoute(j2);
        }
        // If rotate didn't exist or failed, try Ultra-key fallback once before giving up
        const ultraTry = getUltraKey();
        if (ultraTry) {
          try {
            const ru = await doFetch(url, { retries: 1, timeoutMs: Math.max(HTTP_TIMEOUT_MS, 8000), overrideKey: ultraTry }).catch(e=>({ err:e }));
            if (ru && ru.ok) {
              const ju = await ru.json().catch(()=>null);
              resetRestrictedFail(outMint);
              LOG(`[jupQuote] Ultra-key fallback after unrestricted JSON-401 succeeded for ${outMint}`, 'JUP-ULTRA-FB-401');
              return pickFirstRoute(ju);
            } else {
              LOG(`[jupQuote] Ultra-key fallback after unrestricted JSON-401 failed for ${outMint}`, 'JUP-ULTRA-FB-401');
            }
          } catch (e) { LOG(`[jupQuote] Ultra-key attempt after unrestricted JSON-401 threw ${String(e?.message||e)}`, 'JUP-ULTRA-FB-401'); }
        }
        return null;
      }
    } catch (e) {}
    // success -> reset restricted fail counter
    resetRestrictedFail(outMint);
    return pickFirstRoute(json);
  } catch (e) {
    const msg = String(e?.message||e);
    if (isTransientNetMessage(msg) || msg.startsWith('NET_TRANSIENT')) {
      const alt = await jupClientQuoteV6({
        inputMint: inMint,
        outputMint: outMint,
        amountLamports: amount,
        slippageBps,
        onlyDexes: undefined,
        asLegacyTransaction: false,
      }).catch(()=>null);
      if (!alt) incrRestrictedFail(outMint);
      else resetRestrictedFail(outMint);
      return pickFirstRoute(alt);
    }
    throw e;
  }
}
// ======= end replaced jupQuote =======

async function jupExecute(
  route,
  { restrictDex, slippageBps = SLIPPAGE_BPS_BASE, cuPriceUlo = JUP_CU_PRICE_ULO, mintHint } = {}
) {
  if (!JUP_ALLOWED) return null;

  try {
    const inputMint =
      route?.inputMint ||
      route?.routePlan?.[0]?.swapInfo?.inputMint ||
      "So11111111111111111111111111111111111111112";

    const outputMint =
      route?.outputMint ||
      route?.routePlan?.[route?.routePlan?.length - 1]?.swapInfo?.outputMint ||
      mintHint;

    const amountLamports = Number(
      route?.inAmount ||
      route?.inputAmount ||
      0
    );

    if (!inputMint || !outputMint || !amountLamports) {
      throw new Error(`JUP_EXEC_MISSING_FIELDS input=${inputMint} output=${outputMint} lamports=${amountLamports}`);
    }

    const ownerKeypair = await getKeypair();

    LOG(`[JUP-EXEC] starting quoteAndSwapV6 inMint=${inputMint} outMint=${outputMint} amount=${amountLamports}`, 'JUP-EXEC');

    // call Jupiter v6 helper and normalize result
    //await traceBuyDecision({
          //mint,
          //source: "manualBuy",
          //amountLamports: lamports,
          //quote: bestRoute,
          //quoteError: null,
          //timestamp: new Date().toISOString()
        //});
        let raw = await quoteAndSwapV6_wrapper({
          inputMint,
          outputMint,
          amount: amountLamports,
          slippageBps
        });

    LOG(`[JUP-EXEC] quoteAndSwapV6 returned type=${typeof raw}`, 'JUP-EXEC');

    // Normalize different return shapes:
    // - string (signature)
    // - { txid, inAmount, outAmount, ... }
    // - { signature } or { txHash } etc.
    let sig = null;
    try {
      if (!raw) {
        sig = null;
      } else if (typeof raw === 'string') {
        sig = raw;
        raw = { txid: sig };
      } else if (raw?.txid) {
        sig = String(raw.txid);
      } else if (raw?.signature) {
        sig = String(raw.signature);
      } else if (raw?.txHash) {
        sig = String(raw.txHash);
      } else if (raw?.result && typeof raw.result === 'string') {
        sig = String(raw.result);
      }
    } catch (e) {
      LOG(`[JUP-EXEC] normalization error: ${String(e?.message||e)}`, 'JUP-EXEC');
    }

    if (!sig) {
      // if no signature returned, treat as failure to swap and throw to attempt fallback path
      LOG(`[JUP-EXEC] quoteAndSwapV6 returned no txid/signature for mint=${outputMint}`, 'JUP-EXEC');
      throw new Error('JUP_NO_TXID_OR_SIGNATURE');
    }

    LOG(`[JUP-EXEC] ✅ Jupiter swap broadcast sig=${sig}`, 'JUP-EXEC');

    // optionally confirm via rpc hedging
    try { await rpc.confirmSignatureHedge?.(sig, COMMIT); } catch (e) { LOG(`[JUP-EXEC] confirmSignatureHedge err ${String(e?.message||e)}`, 'JUP-EXEC'); }

    return sig;

  } catch (e) {
    const msg = String(e?.message || e);

    // If route isn't live yet: schedule retry & bubble soft error
    if (/route not ready|NO_ROUTE|not tradable/i.test(msg)) {
      try {
        await scheduleMintRetry(
          {
            mint: mintHint || route?.outputMint,
            amountLamports: route?.inAmount || 0,
            source: 'jupiter-swap'
          },
          1
        );
      } catch {}
      // keep throwing so caller sees that route wasn't ready
      throw new Error(`ROUTE_NOT_READY:${msg}`);
    }

    // For other errors, attempt REST fallback swap flow below.
    LOG(`[JUP-EXEC] primary quoteAndSwapV6 error: ${msg} — attempting REST fallback`, 'JUP-EXEC');

    // fallback to REST swap POST
    try {
      const body = {
        userPublicKey: keypair.publicKey.toBase58(),
        wrapAndUnwrapSol: true,
        quoteResponse: route,
        dynamicComputeUnitLimit: true,
        slippageBps,
        asLegacyTransaction: false,
        ...(JUP_SHARED_ACCOUNTS ? { useSharedAccounts: true } : {}),
        ...(JUP_CU_WINS && Number(cuPriceUlo) > 0 ? { computeUnitPriceMicroLamports: Number(cuPriceUlo) } : { prioritizationFeeLamports: 'auto' }),
        ...(restrictDex ? { restrictDexes: (Array.isArray(restrictDex) ? restrictDex : [restrictDex]).map(mapOnlyDexesV6) } : {}),
      };

      const swapUrl = buildSwapUrl();
      const res = await withJupQuotaForMint(
        route?.inputMint || route?.routePlan?.[0]?.swapInfo?.inputMint || 'unknown',
        () =>
          safeJFetch(swapUrl, {
            method: 'POST',
            headers: buildJupHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(body),
            timeoutMs: Math.max(HTTP_TIMEOUT_MS, 10_000),
            on429: jup429Hook,
            domain: 'JUPITER',
            tag: 'JUPITER',
          })
      );

      if (!res || !res.ok) {
        const t = await (res ? res.text().catch(() => '') : Promise.resolve(String(msg).slice(0,200)));
        if (res && res.status === 429) report429(15000);
        if ((res && res.status === 400) && /not[_ ]tradable|not tradable yet|route not ready/i.test(t)) {
          await scheduleMintRetry({ mint: mintHint || route?.outputMint, amountLamports: route?.inAmount || 0, source:'jupiter-swap' }, 1);
          throw new Error(`ROUTE_NOT_READY_HTTP400:${t.slice(0,200)}`);
        }
        throw new Error(`SWAP_HTTP_${res ? res.status : 'NO_RESP'}:${String(t).slice(0,200)}`);
      }

      const json = await res.json().catch(()=>null);
      // 🩵 PATCH: Log and audit empty quote output (no route)
      if (!json?.data?.length) {
        console.warn(
          `[JUP-QUOTE][EMPTY] No route for ${outMint}. amount=${amount/1e9} SOL | url=${url}`
        );
        try {
          await audit({
            type: "warn",
            mint: outMint,
            msg: "Empty quote output",
            context: { amountSol: amount/1e9, url }
          });
        } catch {}
      }
      const b64 = json?.swapTransaction;
      if (!b64) throw new Error('SWAP_NO_TX');

      const vtx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));
      vtx.sign([keypair]);

      // HYBRID SEND (Jito → Helius /fast → RPC fallback)
      const sig = await sendTx(vtx, { confirmAfter: true });
      try { await rpc.confirmSignatureHedge?.(sig, COMMIT); } catch {}
      LOG(`[JUP-EXEC] REST swap broadcast sig=${sig}`, 'JUP-EXEC');
      return sig;
    } catch (errFallback) {
      // completely failed
      LOG(`[JUP-EXEC] REST fallback failed: ${String(errFallback?.message||errFallback)}`, 'JUP-EXEC');
      throw errFallback;
    }
  }
}

/* ============================ Flow helpers ================================ */
function venueHintFor(mint){ try { const h=globalThis._wsRouteDex?.get(mint); return typeof h==='string'?h.toLowerCase():''; } catch { return ''; } }
function setCooldown(mint, reason, ms){ try { mintSetCooldown(mint, ms); } catch{}; try{ const e=(globalThis._mintCooldowns?.get(mint)||{}); e.lastReason=reason; (globalThis._mintCooldowns ||= new Map()).set(mint,e);}catch{} }
function getCooldownRemaining(mint){ try { return mintCooldownRemainingMs(mint); } catch { return 0; } }
async function tryRecord(entry){ try { await recordAttempt(entry); } catch {} }

// ===== Legacy Raydium adapter (disabled — replaced by new raw fallback) =====
async function raydiumRawAdapter(mint, amountLamports){
  // Legacy path disabled to prevent autobuy aborts
  return null;
}

/* ============================ Public API ================================== */
// ✅ Corrected: autoBuyToken is a safe wrapper for _autoBuyToken()
//   No internal strategy handlers here — they exist in _autoBuyToken()
export async function autoBuyToken(mintLike, opts = {}) {
  // Runs _autoBuyToken() within a global buy-lock to avoid concurrent buys
  return withBuyLock(() =>
    _autoBuyToken(mintLike, { ...opts, testMode: false })
  );
}

// ✅ forceBuy: manual trigger with testMode=true (used by /forceBuy, manualBuy, etc.)
export async function forceBuy(mintLike, amountSol = 0.02, opts = {}) {
  return withBuyLock(() =>
    _autoBuyToken(mintLike, { ...opts, amountSol: amountSol ?? 0.02, testMode: true })
  );
}

// ✅ Global buy-lock to serialize buy attempts
globalThis.buyLock = globalThis.buyLock || Promise.resolve();

function withBuyLock(fn) {
  const prev = globalThis.buyLock;
  let release;
  globalThis.buyLock = new Promise((r) => (release = r));
  return prev.then(() => fn()).finally(() => release());
}

/* ================================ Main ==================================== */
export async function _autoBuyToken(mintLike, opts = {}) {
  if (!globalThis.__rateLimiterWarmed) { await warmupRateLimiters(); globalThis.__rateLimiterWarmed = true; }

  ({ mintLike, opts } = normalizeArgs(mintLike, opts));
  const mint = resolveMint(mintLike);
  if (!mint) throw new Error(`Bad mint/symbol: ${mintLike}`);

  // Silent skip: prevent WSOL -> WSOL self-swaps which cause the Meteora/Jupiter "input==output" 400.
  // We return null quietly (no Telegram/message) to match "silent" requirement.
  if (mint === WSOL) {
    try { await tryRecord({ mint, source:'autoBuy', status:'skipped', reason:'SELF_SWAP' }); } catch {}
    return null;
  }

  const DRY_OVERRIDE = !!opts.dryRun;
  const DRY_RUN = DRY_OVERRIDE ? true : isDryRunEnv();

  const picked = pickEffAmountLamports(opts);
  let effAmountLamports = picked ?? BUY_LAMPORTS_DEF;

// ✅ Probe-buy integration

let PROBE_LAMPORTS = 0;
let FULL_LAMPORTS = 0;
if (effAmountLamports > 0) {
  PROBE_LAMPORTS = Math.min(effAmountLamports, 2_500_000);
  FULL_LAMPORTS = effAmountLamports;
}


  LOG(`[autoBuy] ▶️ ${opts.testMode?'TEST ':''}WSOL→${mint} for ${prettyLamports(effAmountLamports)} SOL (DRY_RUN=${DRY_RUN})`, 'BUY');
   audit({
    type: "attempt",
    ts: new Date().toISOString(),
    mint,
    amountSol: effAmountLamports / 1e9
  });
  // ✅ Record probe-buy intent (for probeSellDaemon)
  try {
    await appendProbeBuy({ mint, amountLamports: effAmountLamports });
  } catch (e) {
    LOG(`[autoBuy] (non-fatal) probe append failed: ${String(e?.message || e)}`, 'WARN');
  }

  if (DRY_RUN){
    const fake = mockTxid();
    try {
      const snap = await (typeof getDexscreenerSnapshot === 'function' ? getDexscreenerSnapshot(mint).catch(()=>({symbol:''})) : Promise.resolve({symbol:''}));
      recordBuy?.({ mint, amountSol: effAmountLamports/1e9, txid: fake, symbol: snap.symbol||'' });
      updateHoldings({ mint, symbol: snap.symbol || '', qtyRaw: null, qtyUi: null, lastBuySol: effAmountLamports/1e9, txid: fake, via: 'DRY_RUN' });
    } catch {}
    MAJOR_NOTIFY(`[autoBuy][DRY_RUN] simulated buy ${prettyLamports(effAmountLamports)} SOL -> ${mint}`, `🧪 ${bold('DRY_RUN Buy')}\n${bold('Mint')}: ${code(mint)}\n${bold('Size')}: ${escapeHtml(prettyLamports(effAmountLamports))} SOL\nTX: ${code(fake)}`, 'BUY');
    return { txid: fake, via:'DRY_RUN', buyAmount: effAmountLamports/1e9 };
  }

  // balance check
  const reserveSol = Number(process.env.MIN_BALANCE_SOL ?? 0);
  const feePadSol  = Number(process.env.FEE_PAD_SOL ?? 0.002);
  const haveLamports = Number(await getWalletBalance()).valueOf();
  const haveSol = haveLamports / 1e9;
  const buySol  = effAmountLamports / 1e9;
  const needSol = reserveSol + buySol + feePadSol;
  if (haveSol < needSol) {
    const msg = `[BUY] ⛔ Insufficient SOL: have=${haveSol.toFixed(6)} need≥${needSol.toFixed(6)} (reserve=${reserveSol}, buy=${buySol}, feePad=${feePadSol})`;
    LOG(msg, 'BUY');
    try { globalThis.tgSilent?.(msg); } catch {}
      audit({
      type: "skip",
      ts: new Date().toISOString(),
      mint,
      reason: "INSUFFICIENT_FUNDS",
      details: { haveSol, needSol, reserveSol, buySol, feePadSol }
    });
    return { ok: false, reason: 'INSUFFICIENT_FUNDS', haveSol, needSol };
  }

  // snapshot + blocklist
  const snapFast = await (typeof getDexscreenerSnapshot === 'function' ? getDexscreenerSnapshot(mint).catch(()=>({ lpBest:0,pairs:[],symbol:null,name:null })) : Promise.resolve({ lpBest:0,pairs:[],symbol:null,name:null }));
  const quickSym = snapFast.symbol;
  const FORCE_ALLOW_BLOCKED_SYMBOLS = String(process.env.FORCE_ALLOW_BLOCKED_SYMBOLS ?? 'false') === 'true';
  const DEFAULT_BLOCKLIST = ['USDC','USD','USDT','SOL','WSOL','JUP','JLP'];
  const SYMBOL_BLOCKLIST = String(process.env.SYMBOL_BLOCKLIST ?? process.env.BLOCKED_SYMBOLS ?? DEFAULT_BLOCKLIST.join(','))
    .split(/[,\s]+/).map(s=>s.trim().toUpperCase()).filter(Boolean);
  const SYMBOL_BLOCKLIST_REGEX = process.env.BLOCKED_SYMBOLS_REGEX ? new RegExp(process.env.BLOCKED_SYMBOLS_REGEX,'i') : null;

  if (quickSym && !FORCE_ALLOW_BLOCKED_SYMBOLS) {
    const blocked = SYMBOL_BLOCKLIST.includes(quickSym) || (SYMBOL_BLOCKLIST_REGEX && SYMBOL_BLOCKLIST_REGEX.test(quickSym));
    if (blocked){ SKIP_LOG(mint,'SYMBOL_BLOCKED',{symbol:quickSym}); return null; }
  }

  // LP-based buy sizing
  function getScaledBuySize(lpSol) {
    const base = Number(process.env.BUY_DEFAULT_SOL || 0.01);
    const min = Number(process.env.BUY_MIN_SOL || 0.006);
    const enabled = String(process.env.AUTO_SCALE_BUY_BY_LP || "false").toLowerCase() === "true";
    if (!enabled || !Number.isFinite(lpSol)) return base;

    const thresholds = (process.env.LP_SCALE_THRESHOLDS || "")
      .split(",")
      .map(v => Number(v.trim()))
      .filter(v => v > 0);
    const multipliers = (process.env.LP_SCALE_MULTIPLIERS || "")
      .split(",")
      .map(v => Number(v.trim()))
      .filter(v => v > 0);

    let multiplier = 1;
    for (let i = 0; i < thresholds.length; i++) {
      if (lpSol >= thresholds[i]) multiplier = multipliers[i] ?? multiplier;
      else break;
    }

    const scaled = Math.max(min, base * multiplier);
    return Number(scaled.toFixed(4));
  }

  let lpSol = Number(await getJupLpEstimate(mint)).valueOf();
  if (!Number.isFinite(lpSol) || lpSol < 0) lpSol = 0;

  const scaledBuySol = getScaledBuySize(lpSol);
  effAmountLamports = Math.round(scaledBuySol * 1e9);

  LOG(`[autoBuy] LP(JUP)=${lpSol.toFixed(3)} SOL → scaled buy=${scaledBuySol} SOL (${effAmountLamports} lamports)`, 'BUY');

  // momentum gate
  if (MOMENTUM_ENABLED){
    try {
      const best = (() => {
        let pick=null;
        for (const p of (snapFast.pairs||[])){
          const base=p?.baseToken?.address, quote=p?.quoteToken?.address;
          if (base!==mint && quote!==mint) continue;
          const hasWSOL = (base===WSOL||quote===WSOL);
          let score = (hasWSOL?5:0) + Math.min(4, Math.log10(1+Number(p?.liquidity?.usd||0)));
          if (!pick || score>pick._s) pick = {...p,_s:score};
        } if (pick) delete pick._s; return pick;
      })();

      const tx = best?.txns?.m5 || {};
      const buys  = Number(tx?.buys||0);
      const sells = Number(tx?.sells||0);
      const total = buys+sells;
      const ratio = sells<=0 ? (buys>0?Infinity:0) : buys/sells;
      const vol5  = Number(best?.volume?.m5||0);
      const chg5  = Number(best?.priceChange?.m5||0);
      const base  = best?.baseToken?.address;
      const quote = best?.quoteToken?.address;
      const ageMin = (()=>{ const t=Number(best?.pairCreatedAt||0); return t>0?Math.max(0, Math.round((Date.now()-t)/60000)):0; })();

      const ok = (!MOMENTUM_REQUIRE_WSOL_OR_USDC || base===WSOL || quote===WSOL)
        && total >= MOMENTUM_MIN_TXNS_M5
        && ratio >= MOMENTUM_MIN_BUY_RATIO
        && vol5  >= MOMENTUM_MIN_VOL5M_USD
        && chg5  >= MOMENTUM_MIN_PRICE_M5
        && (MOMENTUM_MAX_AGE_MIN<=0 || ageMin <= MOMENTUM_MAX_AGE_MIN);

      if (!ok) {
        if (MOMENTUM_SOFT) {
          // B1: Soft-fail now becomes a PASS — allow full buy, no probe sizing, no skip.
          LOG(`[autoBuy] ✅ momentum soft-fail treated as PASS (full-size buy)`, 'BUY');
        } else {
          audit({
            type: "skip",
            ts: new Date().toISOString(),
            mint,
            reason: "MOMENTUM_FAIL",
            lp: lpSol,
            details: { buys, sells, total, ratio, vol5, chg5, ageMin }
          });
          SKIP_LOG(mint,'MOMENTUM_FAIL');
          return null;
        }
    }

    } catch (e) {
      LOG(`[autoBuy] momentum-check-error ${String(e?.message||e)}`, 'BUY');
    }
  }

  // mint-gate AI
  try{
    const routeReady0 = !!globalThis._wsRouteReady?.has(mint);
    const hint0 = venueHintFor(mint);
    const bestPair = (snapFast.pairs||[])[0] || null;
    const ageMs = (()=>{ const t=Number(bestPair?.pairCreatedAt||0); return t>0 ? Date.now()-t : -1; })();
    const gate = await evaluateMintGateFromDex(mint, snapFast, { poolOpenedMsAgo: ageMs, creatorsCount: Number(bestPair?.info?.extensions?.creatorCount ?? 1), transferHook:false, freezeAuth:false, routeReady: routeReady0, venueHint: hint0 });
    let gateScore = gate?.score ?? null;
    // ✅ Ensure venuePlan is always defined before early-venue success branches
    let venuePlan = [];
    if (!gate.ok){
      if (MINT_GATE_REQUIRED){ SKIP_LOG(mint,'MINT_GATE_LOW',{score:gate.score,th:gate.threshold}); return null; }
      LOG(`[autoBuy] ⚠️ mintGate soft-fail score=${gate.score}/${gate.threshold}`, 'BUY');
    }
  }catch(e){
    if (MINT_GATE_REQUIRED){ SKIP_LOG(mint,'MINT_GATE_ERR',{err:String(e?.message||e).slice(0,160)}); return null; }
  }

  // Optional Ultra pre-pass
  if (!opts.testMode && ULTRA_ENABLED && ultraSwapFn){
    try {
      const { slip } = { slip: SLIPPAGE_BPS_BASE };
      const ur = await ultraSwapFn({ inputMint: WSOL, outputMint: mint, amount: effAmountLamports, taker: keypair.publicKey.toBase58(), dynamicSlippageBps: slip, asLegacy: false });
      if (ur?.ok && ur.txid){
        MAJOR_NOTIFY(`[autoBuy] Bought via Ultra ${prettyLamports(effAmountLamports)} SOL -> ${mint} tx=${ur.txid}`,
          `✅ ${bold('Buy confirmed')} via Ultra for ${escapeHtml(prettyLamports(effAmountLamports))} SOL\n${bold('Mint')}: ${code(mint)}\nTX: ${link(`https://solscan.io/tx/${ur.txid}`)}`, 'BUY');
        try { recordBuy({ mint, amountSol: effAmountLamports/1e9, txid: ur.txid, symbol: snapFast.symbol||'' }); } catch {}
        updateHoldings({ mint, symbol: snapFast.symbol || '', qtyRaw: null, qtyUi: Number(ur?.receivedUiTokens ?? ur?.receivedTokens ?? 0) || null, lastBuySol: effAmountLamports/1e9, txid: ur.txid, via: 'Ultra' });
        audit({
          type: "success",
          ts: new Date().toISOString(),
          mint,
          via: "Ultra",
          amountSol: effAmountLamports / 1e9,
          lp: lpSol,
          score: gateScore,
          venuePlan
        });
        return { txid: ur.txid, via:'Ultra', buyAmount: effAmountLamports/1e9 };
      }
    } catch(e){ LOG(`[autoBuy] Ultra pre-pass skipped: ${e?.message||e}`, 'FALLBACK'); }
  }

  // Optional Meteora pre-pass
  if (!opts.testMode && METEORA_ENABLED && typeof tryMeteoraRawSwap === 'function'){
    try {
      const { slip } = { slip: SLIPPAGE_BPS_BASE };
      // explicit mapping to avoid self-swap when token === WSOL
      const mr = await tryMeteoraRawSwap({ inputMint: WSOL, outputMint: mint, amountLamports: effAmountLamports, slippageBps: slip });
      if (mr?.txid){
        MAJOR_NOTIFY(`[autoBuy] Bought via Meteora ${prettyLamports(effAmountLamports)} SOL -> ${mint} tx=${mr.txid}`,
          `✅ ${bold('Buy confirmed')} via ${escapeHtml(mr.venue||'Meteora')} for ${escapeHtml(prettyLamports(effAmountLamports))} SOL\n${bold('Mint')}: ${code(mint)}\nTX: ${link(`https://solscan.io/tx/${mr.txid}`)}`, 'BUY');
        try { recordBuy({ mint, amountSol: effAmountLamports/1e9, txid: mr.txid, symbol: snapFast.symbol||'' }); } catch {}
        updateHoldings({ mint, symbol: snapFast.symbol || '', qtyRaw: null, qtyUi: Number(mr?.receivedUiTokens ?? mr?.receivedTokens ?? mr?.amountOutUi ?? 0) || null, lastBuySol: effAmountLamports/1e9, txid: mr.txid, via: mr.venue || 'Meteora' });
        audit({
          type: "success",
          ts: new Date().toISOString(),
          mint,
          via: mr.venue || "Meteora",
          amountSol: effAmountLamports / 1e9,
          lp: lpSol,
          score: gateScore,
          venuePlan
        });
        return { txid: mr.txid, via: mr.venue||'Meteora', buyAmount: effAmountLamports/1e9 };
      }
    } catch(e){ LOG(`[autoBuy] Meteora pre-pass skipped: ${e?.message||e}`, 'FALLBACK'); }
  }
  // TEST quick-path (for force/test buys)
  if (opts.testMode){
    try {
      if (ULTRA_ENABLED && ultraSwapFn){
        const { slip } = { slip: SLIPPAGE_BPS_BASE };
        const ur = await ultraSwapFn({ inputMint: WSOL, outputMint: mint, amount: effAmountLamports, taker: keypair.publicKey.toBase58(), dynamicSlippageBps: slip, asLegacy:false });
        if (ur?.txid){
          MAJOR_NOTIFY(`[autoBuy][TEST] Ultra tx=${ur.txid}`, `✅ ${bold('Test buy confirmed')} via Ultra\n${bold('Mint')}: ${code(mint)}\nTX: ${link(`https://solscan.io/tx/${ur.txid}`)}`, 'BUY');
          updateHoldings({ mint, symbol: snapFast.symbol || '', qtyRaw: null, qtyUi: Number(ur?.receivedUiTokens ?? ur?.receivedTokens ?? 0) || null, lastBuySol: effAmountLamports/1e9, txid: ur.txid, via: 'Ultra' });
          audit({
            type: "success",
            ts: new Date().toISOString(),
            mint,
            via: "Ultra",
            amountSol: effAmountLamports / 1e9,
            lp: lpSol,
            score: gateScore,
            venuePlan
          });
          return { txid: ur.txid, via:'Ultra', buyAmount: effAmountLamports/1e9 };
        }
      }

      // Jupiter first + fallback (best-effort; don't block attempts ladder)
      if (JUP_ALLOWED) {
        const { slip, cu } = { slip: SLIPPAGE_BPS_BASE, cu: JUP_CU_PRICE_ULO };
        try {
          const route = await jupQuote({ inputMint: WSOL, outputMint: mint, amount: effAmountLamports, slippageBps: slip, direct: false }).catch(()=>null);
          if (route) {
            const impact = Number(route?.priceImpactPct ?? 0);
            if (!Number.isFinite(impact) || impact <= MAX_PRICE_IMPACT_PCT) {
              try {
                const sig = await jupExecute(route, { slippageBps: slip, cuPriceUlo: cu, mintHint: mint });
                if (sig) {
                  MAJOR_NOTIFY(`[autoBuy][TEST] Jupiter tx=${sig}`, `✅ ${bold('Test buy confirmed')} via ${escapeHtml(detectAmmFromRoute(route))}\n${bold('Mint')}: ${code(mint)}\nTX: ${link(`https://solscan.io/tx/${sig}`)}`, 'BUY');
                  updateHoldings({ mint, symbol: snapFast.symbol || '', qtyRaw: String(route?.outAmount ?? 0) || null, qtyUi: null, lastBuySol: effAmountLamports/1e9, txid: sig, via: 'Jupiter-any' });
                  return { txid: sig, via: 'Jupiter-any', buyAmount: effAmountLamports/1e9 };
                }
              } catch (e) {
                LOG(`[JUP-EXEC] primary quoteAndSwapV6 error in TEST branch: ${String(e?.message||e)}`, 'JUP-EXEC');
                // allow attempts ladder (and REST fallback) to run
              }
            }
          }
        } catch (e) {
          LOG(`[JUP-EXEC] quote error in TEST branch: ${String(e?.message||e)}`, 'JUP-EXEC');
        }
      }

      // Raydium raw attempt
      const rawRay = await raydiumRawAdapter(mint, effAmountLamports).catch(()=>null);
      if (rawRay?.txid) {
        MAJOR_NOTIFY(`[autoBuy][TEST] Raydium tx=${rawRay.txid}`, `✅ ${bold('Test buy confirmed')} via Raydium\n${bold('Mint')}: ${code(mint)}\nTX: ${link(`https://solscan.io/tx/${rawRay.txid}`)}`, 'BUY');
        updateHoldings({ mint, symbol: snapFast.symbol || '', qtyRaw: null, qtyUi: Number(rawRay?.receivedUiTokens ?? rawRay?.receivedTokens ?? 0) || null, lastBuySol: effAmountLamports/1e9, txid: rawRay.txid, via: 'RaydiumRaw' });
        return { ...rawRay, via:'RaydiumRaw' };
      }

      // Meteora raw attempt
      const rawMet = await tryMeteoraRawSwap?.({ inputMint: WSOL, outputMint: mint, amountLamports: effAmountLamports, slippageBps: SLIPPAGE_BPS_BASE }).catch(()=>null);
      if (rawMet?.txid) {
        MAJOR_NOTIFY(`[autoBuy][TEST] Meteora tx=${rawMet.txid}`, `✅ ${bold('Test buy confirmed')} via ${escapeHtml(rawMet.venue||'Meteora')}\n${bold('Mint')}: ${code(mint)}\nTX: ${link(`https://solscan.io/tx/${rawMet.txid}`)}`, 'BUY');
        updateHoldings({ mint, symbol: snapFast.symbol || '', qtyRaw: null, qtyUi: Number(rawMet?.receivedUiTokens ?? rawMet?.receivedTokens ?? rawMet?.amountOutUi ?? 0) || null, lastBuySol: effAmountLamports/1e9, txid: rawMet.txid, via: rawMet.venue || 'Meteora' });
        return { txid: rawMet.txid, via: rawMet.venue||'Meteora', buyAmount: effAmountLamports/1e9 };
      }

      // No immediate test-path success. Log and fall through to Attempts ladder
      SKIP_LOG(mint,'NO_JUP_AND_NO_RAW_TX');
      LOG(`[autoBuy][TEST] No immediate test-path tx for mint=${mint}. Falling through to Attempts ladder.`, 'JUP-EXEC');

    } catch(e){
      // preserve earlier behavior for internal TEST errors
      return { txid:null, via:'None', buyAmount:0, reason: e.message||('FAILED') };
    }
  }

  // Attempts loop — core trading ladder

  let attempt=0, lastError='', consecutiveNoRoute=0, notTradableStreak=0;
  const maxTries = Math.max(1, Math.min(MAX_ATTEMPTS, MAX_ATTEMPTS));
  const hint = venueHintFor(mint);
  if (hint) LOG(`[autoBuy] ℹ️ venue hint=${hint}`, 'BUY');

  while (attempt < maxTries){
    const cool = getCooldownRemaining(mint);
    const routeReady = !!globalThis._wsRouteReady?.has(mint);
    if (cool>0 && !(String(process.env.BYPASS_COOLDOWN_ON_WS_READY ?? 'true')==='true' && routeReady)){
      await tryRecord({ mint, source:'autoBuy', status:'retry', reason:'COOLDOWN_ACTIVE' });
      await sleep(Math.min(cool, 3000));
      continue;
    }

    attempt++;
    const { slip, cu } = { slip: SLIPPAGE_BPS_BASE, cu: JUP_CU_PRICE_ULO };
    const baseBackoff = Math.min(RETRY_DELAY_MS * (attempt<=5?1:attempt<=20?1.25:1.5), 7000);
    const backoff = jitter(baseBackoff);

    const snap = await (typeof getDexscreenerSnapshot === 'function' ? getDexscreenerSnapshot(mint) : Promise.resolve({}));
    let lp = snap.lpBest || 0;

    // pumpPortal first attempt
    if (attempt===1){
      try {
        let res = await pumpTradeLocalBuy(mint, effAmountLamports, { pool:'pump' }).catch(()=>null);
        if (!res?.txid) res = await pumpTradeLocalBuy(mint, effAmountLamports, { pool:'auto' }).catch(()=>null);
        if (res?.txid){
          MAJOR_NOTIFY(`[autoBuy] Bought via ${res.via} tx=${res.txid}`, `✅ ${bold('Buy confirmed')} via ${escapeHtml(res.via)} for ${escapeHtml(prettyLamports(effAmountLamports))} SOL\n${bold('Mint')}: ${code(mint)}\nTX: ${link(`https://solscan.io/tx/${res.txid}`)}`, 'BUY');
          try { recordBuy({ mint, amountSol: effAmountLamports/1e9, txid: res.txid, symbol: snap.symbol||'' }); } catch {}
          updateHoldings({ mint, symbol: snap.symbol || '', qtyRaw: null, qtyUi: Number(res?.receivedUiTokens ?? res?.receivedTokens ?? 0) || null, lastBuySol: effAmountLamports/1e9, txid: res.txid, via: res.via || 'pump' });
          return { ...res, buyAmount: effAmountLamports/1e9 };
        }
      } catch(e){ LOG(`[autoBuy] pumpPortal buy failed: ${String(e?.message||e)}`, 'BUY'); }
    }

    // 🩵 PATCH START — Hybrid LP readiness override
    // LP wait / fast Raydium one-shot
    if (lp < NO_LP_THRESHOLD_SOL && !routeReady && !MOMENTUM_FORCE_PASS) {
      try {
        // 🧩 NEW: Check Jupiter directly if LP appears 0
        const probeRoute = await jupQuote({
          inputMint: WSOL,
          outputMint: mint,
          amount: Math.min(effAmountLamports, 2_000_000), // small probe
          slippageBps: SLIPPAGE_BPS_BASE,
          direct: false
        }).catch(() => null);

        const outAmt = Number(probeRoute?.outAmount ?? 0);
        const impact = Number(probeRoute?.priceImpactPct ?? 0);
        const jupOk = outAmt > 0 && outAmt < 1e15 && (impact >= 0 || impact <= MAX_PRICE_IMPACT_PCT);

        if (jupOk) {
      LOG(`[DLMM-PROBE] 🚀 LP looks zero but Jupiter route exists → performing probe-buy`, 'PROBE');

      const probeLamports = Math.max(
        500000, // ~0.0005 SOL
        Math.min(effAmountLamports * 0.05, 5000000) // max ~0.005 SOL
      );

      try {
        const probe = await quoteAndSwapV6_wrapper({
          inputMint: WSOL,
          outputMint: mint,
          amount: probeLamports,
          slippageBps: SLIPPAGE_BPS_BASE
        });

        if (probe?.txid) {
          LOG(`[DLMM-PROBE] ✅ probe-buy tx=${probe.txid}  amount=${probeLamports/1e9} SOL`, 'PROBE');
          try { globalThis.enqueueProbeSell?.(mint, probe.txid); } catch {}
          lp = 1;
        } else {
          LOG(`[DLMM-PROBE] ❌ probe-buy returned no txid`, 'PROBE');
          return null;
        }
      } catch (e) {
        LOG(`[DLMM-PROBE] ❌ probe-buy failed: ${String(e?.message||e)}`, 'PROBE');
        return null;
      }
        }
      } catch (e) {
        LOG(`[LP-OVERRIDE] probe failed ${String(e?.message || e)}`, 'BUY');
      }

      // retain WS probe enqueueing / watch (helps other daemons)
      try { globalThis.enqueueWsProbe?.(mint); } catch {}
      try { globalThis.addPoolWatch?.(mint); } catch {}

      // small pause to give WS / route a moment to appear
      await sleep(250);

      // 🩵 PATCH START (RouteReady probe integration)
      // - Record route-ready timestamps and allow an 8s window to act immediately after route-ready dispatch.
      // - Env knob: ROUTE_READY_WINDOW_MS (ms, default 8000)
      globalThis._wsRouteReadyTs = globalThis._wsRouteReadyTs || new Map();
      const ROUTE_READY_WINDOW_MS = Number(process.env.ROUTE_READY_WINDOW_MS ?? 8000);

      // If WS set the routeReady flag somewhere else, record first-seen timestamp
      if (routeReady && !globalThis._wsRouteReadyTs.has(mint)) {
        try { globalThis._wsRouteReadyTs.set(mint, Date.now()); } catch {}
      }

      const routeReadyTs = globalThis._wsRouteReadyTs.get(mint) || 0;
      const routeReadyAge = routeReadyTs ? (Date.now() - routeReadyTs) : Number.POSITIVE_INFINITY;
      const routeReadyImmediate = routeReady && (routeReadyAge <= ROUTE_READY_WINDOW_MS);

      // If the timestamp is stale, remove it so subsequent checks don't mis-classify
      if (routeReadyTs && routeReadyAge > ROUTE_READY_WINDOW_MS) {
        try { globalThis._wsRouteReadyTs.delete(mint); } catch {}
      }

      if (routeReadyImmediate) {
        LOG(`[autoBuy] ▶️ routeReadyImmediate detected for ${mint} (age=${routeReadyAge}ms) — will prioritise direct Jupiter quoting`, 'BUY-ROUTE-READY');
      }
      // 🩵 PATCH END (RouteReady probe integration)

      // 🩵 STOP infinite WAIT_ROUTE_READY loops after few tries (existin g logic)
      globalThis._waitRouteCount = globalThis._waitRouteCount || new Map();
      const wr = globalThis._waitRouteCount.get(mint) || 0;
      globalThis._waitRouteCount.set(mint, wr + 1);

      if (attempt >= 3 || wr >= 5) {
        try {
          const safeMint = typeof mint === 'string' ? mint : String(mint?.mint || mint || 'UNKNOWN');
          const payload = {
            mint: safeMint,
            lastReason: 'WAIT_ROUTE_READY_MAX',
            lp: Number(lp) || 0,
            ts: Date.now(),
            meta: {
              phase: 'BUY',
              venue: 'autoBuyREST',
              routeReady: false,
              retries: attempt,
              waitCount: wr,
            },
          };
          if (safeMint && safeMint !== 'UNKNOWN') {
            await recordMissed(safeMint, payload);
          } else {
            LOG(`[autoBuy] ⚠️ Skipping recordMissed — invalid mint ${String(mint)}`, 'BUY');
          }
        } catch (e) {
          LOG(`[autoBuy] recordMissed failed: ${String(e?.message || e)}`, 'BUY');
        }
          audit({
            type: "skip",
            ts: new Date().toISOString(),
            mint,
            reason: "WAIT_ROUTE_READY_MAX",
            lp,
            details: { attempts: attempt, waitCount: wr }
          });
        SKIP_LOG(mint, 'WAIT_ROUTE_READY_MAX', { lp, attempts: attempt, total: wr });
        globalThis._waitRouteCount.delete(mint);
        return null;
      }

      // NOTE: we **no longer** `continue` here — we proceed into strategy ladder even if LP was low.
      // This enables aggressive DLMM buys (Meteora / direct Jupiter) when possible.
    }

    // Honeypot / sellability
    //if (globalThis.honeypotEnabled !== false && !FORCE_IGNORE_SELLABILITY){
      //try {
        //const hp = await isLikelySellable(mint, { slippageBps: slip });
        //if (!hp.sellable){
          //reportSellRouteNotReady(mint);
          //if (STRICT_SELLABILITY){ SKIP_LOG(mint,'NOT_SELLABLE_STRICT',{hp}); await sleep(backoff); continue; }
        //}
      //} catch (e) { LOG(`[autoBuy] honeypot check error ${String(e?.message||e)}`, 'BUY'); }
    //}

    // Strategy order with hint
    // ↑ We changed the ladder to prefer Meteora -> Jupiter -> Raydium -> Pump -> Ultra
    let order;
    if (hint==='pump') order = ['METEORA_RAW','JUP_PUMP','JUP_ANY','RAYDIUM_RAW','ULTRA'];
    else if (hint==='meteora') order = ['METEORA_RAW','JUP_ANY','RAYDIUM_RAW','JUP_PUMP','ULTRA'];
    else if (hint==='raydium') order = ['METEORA_RAW','JUP_ANY','RAYDIUM_RAW','JUP_RAYDIUM','JUP_PUMP','ULTRA'];
    else order = ['METEORA_RAW','JUP_ANY','RAYDIUM_RAW','PUMP','ULTRA'];
    const venuePlan = Array.isArray(order) ? order.slice() : [];

    // Filter by enabled flags so we don't attempt non-enabled venues
    if (!METEORA_ENABLED) order = order.filter(x => x !== 'METEORA_RAW' && x !== 'JUP_METEORA');
    if (!RAYDIUM_ENABLED) order = order.filter(x => x !== 'RAYDIUM_RAW' && x !== 'JUP_RAYDIUM');
    if (!ULTRA_ENABLED || !ultraSwapFn) order = order.filter(x => x !== 'ULTRA');

    // ✅ PATCH — ensure JUP_ANY always remains if Jupiter is functional
    // Even if JUP_ALLOWED is false due to env parsing error,
    // allow JUP_ANY for diagnostic and fallback.
    if (!JUP_ALLOWED) {
      LOG(`[autoBuy] ⚠️ JUP_ALLOWED=false but forcing JUP_ANY into order for diagnostics`, 'BUY');
      if (!order.includes('JUP_ANY')) order.push('JUP_ANY');
    }
    // ✅ Diagnostic — show the active venue strategy order
    LOG(`[DEBUG] Strategy order for ${mint}: ${order.join(', ')}`, 'BUY');

    // iterate strategies
    for (const strat of order){
      try {
        // METEORA_RAW (prioritised)
        if (strat==='METEORA_RAW' && METEORA_ENABLED){
          const mr = await tryMeteoraRawSwap?.({ inputMint: WSOL, outputMint: mint, amountLamports: effAmountLamports, slippageBps: slip, retries: 3 }).catch(()=>null);
          if (mr?.txid){
            MAJOR_NOTIFY(`[autoBuy] Bought via ${mr.venue||'Meteora'} tx=${mr.txid}`, `✅ ${bold('Buy confirmed')} via ${escapeHtml(mr.venue||'Meteora')}\n${bold('Mint')}: ${code(mint)}\nTX: ${link(`https://solscan.io/tx/${mr.txid}`)}`, 'BUY');
            try{ recordBuy({ mint, amountSol: effAmountLamports/1e9, txid: mr.txid, symbol: snap.symbol||'' });}catch{}
            updateHoldings({ mint, symbol: snap.symbol || '', qtyRaw: null, qtyUi: Number(mr?.receivedUiTokens ?? mr?.receivedTokens ?? mr?.amountOutUi ?? 0) || null, lastBuySol: effAmountLamports/1e9, txid: mr.txid, via: mr.venue || 'Meteora' });
            audit({
              type: "success",
              ts: new Date().toISOString(),
              mint,
              via: mr.venue || "Meteora",
              amountSol: effAmountLamports / 1e9,
              lp: lpSol,
              score: gateScore,
              venuePlan
            });
            return { txid: mr.txid, via: mr.venue||'Meteora', buyAmount: effAmountLamports/1e9 };
          }
        }

        // ULTRA (kept as last fallback in old code, but we call it only when configured)
        if (strat==='ULTRA'){
          const ur = await ultraSwapFn?.({ inputMint: WSOL, outputMint: mint, amount: effAmountLamports, taker: keypair.publicKey.toBase58(), dynamicSlippageBps: slip, asLegacy:false }).catch(()=>null);
          if (ur?.txid){
            MAJOR_NOTIFY(`[autoBuy] Bought via Ultra tx=${ur.txid}`, `✅ ${bold('Buy confirmed')} via Ultra\n${bold('Mint')}: ${code(mint)}\nTX: ${link(`https://solscan.io/tx/${ur.txid}`)}`, 'BUY');
            try{ recordBuy({ mint, amountSol: effAmountLamports/1e9, txid: ur.txid, symbol: snap.symbol||'' }); }catch{}
            updateHoldings({ mint, symbol: snap.symbol || '', qtyRaw: null, qtyUi: Number(ur?.receivedUiTokens ?? ur?.receivedTokens ?? 0) || null, lastBuySol: effAmountLamports/1e9, txid: ur.txid, via: 'Ultra' });
            audit({
              type: "success",
              ts: new Date().toISOString(),
              mint,
              via: "Ultra",
              amountSol: effAmountLamports / 1e9,
              lp: lpSol,
              score: gateScore,
              venuePlan
            });
            return { txid: ur.txid, via:'Ultra', buyAmount: effAmountLamports/1e9 };
          }
        }

        // JUP_PUMP (pump-first if present in ladder)
        if (strat==='JUP_PUMP'){
          const r = await jupQuote({ inputMint: WSOL, outputMint: mint, amount: effAmountLamports, slippageBps: slip, onlyDexes:'Pump', direct:true });
          if (r){
            const impact = Number(r?.priceImpactPct ?? 0);
            if (!(Number.isFinite(impact)&&impact>MAX_PRICE_IMPACT_PCT)){
              const r = await quoteAndSwapV6_wrapper({
                inputMint: WSOL,
                outputMint: mint,
                amount: effAmountLamports,
                slippageBps: slip
              });

              if (!r || !r.txid) {
              LOG(`[JUP-EXEC] swap failed or returned no txid`, 'JUP-EXEC');
              throw new Error('JUP_NO_TXID');
            }

            const sig = r.txid;
            LOG(`[JUP-EXEC] ✅ Jupiter swap broadcast sig=${sig}`, 'JUP-EXEC');

              MAJOR_NOTIFY(`[autoBuy] Bought via Pump tx=${sig}`, `✅ ${bold('Buy confirmed')} via Pump\n${bold('Mint')}: ${code(mint)}\nTX: ${link(`https://solscan.io/tx/${sig}`)}`, 'BUY');
              try { recordBuy({ mint, amountSol: Number(r?.inAmount ?? effAmountLamports)/1e9, txid: sig, symbol: snap.symbol||'' }); } catch {}
              updateHoldings({ mint, symbol: snap.symbol || '', qtyRaw: String(r?.outAmount ?? 0) || null, qtyUi: null, lastBuySol: Number(r?.inAmount ?? effAmountLamports)/1e9, txid: sig, via: 'JUP-Pump' });
              return { txid: sig, via:'JUP-Pump', buyAmount: effAmountLamports/1e9 };
            }
          }
        }
        // JUP_ANY → Use unified V6 engine (no legacy REST)
        if (strat === 'JUP_ANY') {
          try {
            LOG(`[JUP-EXEC] Attempting Jupiter ANY route swap for mint=${mint}`, 'JUP-EXEC');

            const r = await quoteAndSwapV6_wrapper({
              inputMint: WSOL,
              outputMint: mint,
              amount: effAmountLamports,
              slippageBps: SLIPPAGE_BPS_BASE
            });

            if (!r || !r.txid) {
              LOG(`[JUP-EXEC] ❌ Jupiter V6 swap failed or returned no txid`, 'JUP-EXEC');
              throw new Error('JUP_V6_NO_TXID');
            }

            const sig = r.txid;
            LOG(`[JUP-EXEC] ✅ Jupiter ANY (V6) swap broadcast sig=${sig}`, 'JUP-EXEC');

            MAJOR_NOTIFY(
              `[autoBuy] Bought via Jupiter V6 tx=${sig}`,
              `✅ ${bold('Buy confirmed')} via Jupiter V6\n${bold('Mint')}: ${code(mint)}\nTX: ${link(`https://solscan.io/tx/${sig}`)}`,
              'BUY'
            );

            try {
              recordBuy({
                mint,
                amountSol: effAmountLamports / 1e9,
                txid: sig,
                symbol: snap.symbol || ''
              });
            } catch {}

            updateHoldings({
              mint,
              symbol: snap.symbol || '',
              qtyRaw: null,
              qtyUi: null,
              lastBuySol: effAmountLamports / 1e9,
              txid: sig,
              via: 'JUP-V6'
            });

            audit({
              type: 'success',
              ts: new Date().toISOString(),
              mint,
              via: 'JUP-V6',
              amountSol: effAmountLamports / 1e9,
              lp: lpSol,
              score: gateScore,
              venuePlan
            });

            return { txid: sig, via: 'JUP-V6', buyAmount: effAmountLamports / 1e9 };
            } catch (err) {
            LOG(`[JUP-EXEC] ❌ Error for ${mint}: ${err.message}`, 'ERROR');
            }
        } 
        // end strat === 'JUP_ANY'

        // RAYDIUM_RAW
        if (strat==='RAYDIUM_RAW' && RAYDIUM_ENABLED){
          const rr = await raydiumRawAdapter(mint, effAmountLamports);
          if (rr?.txid){
            MAJOR_NOTIFY(`[autoBuy] Bought via Raydium tx=${rr.txid}`, `✅ ${bold('Buy confirmed')} via Raydium\n${bold('Mint')}: ${code(mint)}\nTX: ${link(`https://solscan.io/tx/${rr.txid}`)}`, 'BUY');
            try{ recordBuy({ mint, amountSol: effAmountLamports/1e9, txid: rr.txid, symbol: snap.symbol||'' }); }catch{}
            updateHoldings({ mint, symbol: snap.symbol || '', qtyRaw: null, qtyUi: Number(rr?.receivedUiTokens ?? rr?.receivedTokens ?? 0) || null, lastBuySol: effAmountLamports/1e9, txid: rr.txid, via: 'RaydiumRaw' });
            return { ...rr, via:'RaydiumRaw' };
          } else if (!opts.testMode) {
            setCooldown(mint,'RAYDIUM_NO_TXID',COOLDOWN_RAYDIUM_FAIL_MS);
            reportNoRoute(mint,COOLDOWN_NO_ROUTE_MS);
          }
        }

        // METEORA_RAW (if still present in order, handled earlier mostly)
        if (strat==='METEORA_RAW' && METEORA_ENABLED){
          const mr = await tryMeteoraRawSwap?.({ inputMint: WSOL, outputMint: mint, amountLamports: effAmountLamports, slippageBps: slip, retries: 8, delayMs: 2000 }).catch(()=>null);
          if (mr?.txid){
            MAJOR_NOTIFY(`[autoBuy] Bought via ${mr.venue||'Meteora'} tx=${mr.txid}`, `✅ ${bold('Buy confirmed')} via ${escapeHtml(mr.venue||'Meteora')}\n${bold('Mint')}: ${code(mint)}\nTX: ${link(`https://solscan.io/tx/${mr.txid}`)}`, 'BUY');
            try{ recordBuy({ mint, amountSol: effAmountLamports/1e9, txid: mr.txid, symbol: snap.symbol||'' });}catch{}
            updateHoldings({ mint, symbol: snap.symbol || '', qtyRaw: null, qtyUi: Number(mr?.receivedUiTokens ?? mr?.receivedTokens ?? mr?.amountOutUi ?? 0) || null, lastBuySol: effAmountLamports/1e9, txid: mr.txid, via: mr.venue || 'Meteora' });
            audit({
              type: "success",
              ts: new Date().toISOString(),
              mint,
              via: mr.venue || "Meteora",
              amountSol: effAmountLamports / 1e9,
              lp: lpSol,
              score: gateScore,
              venuePlan
            });
            return { txid: mr.txid, via: mr.venue||'Meteora', buyAmount: effAmountLamports/1e9 };
          }
        }

      } catch(e){
        const msg = String(e?.message||e);
        lastError = msg;
        if (/HTTP\s*400|ROUTE_NOT_READY|NOT_TRADABLE|not tradable yet/i.test(msg)) {
          appendMintDebugLine(`[route-not-ready-detect] ${new Date().toISOString()} mint=${mint} msg=${msg.slice(0,120)}`);
          await scheduleMintRetry({ mint, amountLamports: effAmountLamports, source: 'autoBuyToken' }, 1);
        }
        if (/429|RATE_LIMIT/.test(msg)) { report429(15000); await tryRecord({ mint, source:'autoBuy', status:'retry', reason:'JUP_RATE_LIMIT' }); }
        if (/NO_ROUTE/.test(msg)) { if (!opts.testMode) { consecutiveNoRoute++; setCooldown(mint,'NO_ROUTE',COOLDOWN_NO_ROUTE_MS); reportNoRoute(mint,COOLDOWN_NO_ROUTE_MS); } }
        if (/NOT_TRADABLE/.test(msg)) { if (!opts.testMode) { notTradableStreak++; setCooldown(mint,'NOT_TRADABLE',COOLDOWN_NOT_TRADABLE_MS); reportNotTradable(mint,COOLDOWN_NOT_TRADABLE_MS); } }
        if (isTransientNetMessage(msg) || /NET_TRANSIENT/.test(msg)) { if (!opts.testMode) { setCooldown(mint,'NET_ERR',COOLDOWN_NET_MIN_MS); await tryRecord({ mint, source:'autoBuy', status:'retry', reason:'NET_ERR' }); } }
      }
    } // end strategy loop

    await sleep(consecutiveNoRoute>3 ? Math.max(backoff,3500) : backoff);
  } // end attempts while

  await tryRecord({ mint, source:'autoBuy', status:'failed', reason:'GIVE_UP', extra:{ lastError } });
  try { await recordMissed(mint, { lastReason:'GIVE_UP' }); } catch {}
  MAJOR_NOTIFY(`[autoBuy] GIVE_UP ${mint} lastError=${String(lastError||'unknown').slice(0,180)}`, `⛔ ${bold('Stopped after max attempts')}\n${bold('Mint')}: ${code(mint)}\n${bold('Last reason')}: ${escapeHtml(String(lastError||'unknown').slice(0,180))}`, 'BUY');
  audit({
    type: "fail",
    ts: new Date().toISOString(),
    mint,
    reason: "GIVE_UP",
    details: { lastError }
  });
  SKIP_LOG(mint,'GIVE_UP',{ lastError });
  return null;
}

/* ====================== DEBUG/skip helper (top-level) ===================== */
function SKIP_LOG(mint, reason, info = {}) {
  try {
    const payload = {
      type: "skip",
      ts: new Date().toISOString(),
      mint,
      reason,
      info
    };

    // ✅ NEW: write structured diagnostic record
    try { recordBuyAuditAttempt_import(payload); } catch {}

    const tag = `[AUTO BUY SKIP]`;
    const mid = (mint && (mint.toString ? mint.toString() : String(mint))) || '<no-mint>';
    try { LOG(`${tag} ${reason}`, 'BUY'); } catch {}
    try { console.info(tag, JSON.stringify(payload)); } catch {}
    try {
      if (typeof globalThis.sendTelegramMessage === 'function') {
        const text = `${tag} ${mid} ${reason} ${Object.keys(info||{}).length?JSON.stringify(info):''}`;
        globalThis.sendTelegramMessage(text.slice(0, 300));
      }
    } catch {}
    try { globalThis.__lastAutoBuySkip = payload; } catch {}
  } catch {}
}

/* ============================ Retry listener hook ============================ */
if (!globalThis.__mintRetryBound) {
  globalThis.__mintRetryBound = true;

  process.on('sniper:retryMint', async ({ opts, attempt }) => {
    const mint = opts?.mint || opts?.tokenMint;
    const ts = new Date().toISOString();
    const line = `[retry-exec] ${ts} mint=${mint} attempt=${attempt}`;
    appendMintDebugLine(line);

    try {
      if (typeof isMintCooling === 'function' && await isMintCooling(mint)) {
        appendMintDebugLine(`[retry-skip-cooling] ${new Date().toISOString()} mint=${mint}`);
        return;
      }

      if (globalThis.buyLock && globalThis.buyLock instanceof Promise) {
        appendMintDebugLine(`[retry-wait-lock] ${new Date().toISOString()} mint=${mint}`);
        await globalThis.buyLock.catch(() => {});
      }

      appendMintDebugLine(`[retry-start] ${new Date().toISOString()} mint=${mint}`);
      await _autoBuyToken(mint, { ...opts, retryAttempt: attempt, silent: true }).catch(err=>{
        appendMintDebugLine(`[retry-exec-failed] ${new Date().toISOString()} mint=${mint} err=${String(err?.message||err)}`);
      });
      appendMintDebugLine(`[retry-done] ${new Date().toISOString()} mint=${mint}`);
    } catch (err) {
      appendMintDebugLine(`[retry-error] ${new Date().toISOString()} mint=${mint} err=${String(err?.message || err)}`);
    }
  });

  appendMintDebugLine(`[retry-listener] ${new Date().toISOString()} bound=true`);
}

/* ============================ CLI convenience ============================= */
if (import.meta.url === `file://${process.argv[1]}`) {
  (async () => {
    const [_node, _file, symOrMint, solStr] = process.argv;
    const mint = resolveMint(symOrMint || process.env.FORCE_BUY_MINT || 'USDC');
    const amountSol = Number(solStr ?? '0.02');
    if (!mint) throw new Error(`Bad mint: ${symOrMint}`);
    const res = await forceBuy(mint, amountSol);
    LOG(`[TEST-MODE RESULT] ${JSON.stringify(res)}`, 'BUY');
    process.exit(0);
  })().catch(e => { console.error(e); process.exit(1); });
}
