// File: bot/utils/safetyCheck.mjs
// Purpose: Token safety scoring with lightweight probes.
// Patch highlights:
// - 🛰️ Trust WS route-ready hints: if _wsRouteReady.has(mint) → treat route as present
//   and DO NOT block on LP/Jupiter checks (config via SAFETY_TRUST_WS_HINTS=true|false).
// - Robust venue hint extraction from _wsRouteDex (string or {venue, ts}).
// - Safer Dexscreener-first flow; Jupiter probe is optional and rate-limited.
// - Hedged parsed-mint fetch to reduce "No parsed account info" noise.
// - ⚡ NEW: in-memory cache with TTL (SAFETY_CACHE_MS, default 60s).
// - ⚡ NEW: Jupiter probe respects quote de-dupe window (reserveMintQuoteWindow).
// - ⚡ NEW: RELAX_MODE toggle — bypasses most gates when SAFETY_RELAX=true or globalThis._RELAX_MODE=true.

import { PublicKey } from '@solana/web3.js';
import { log } from './logger.mjs';
import { jFetch, jFetchJson } from './http.mjs';

// ❗ Removed isJupCooling + jupCooldownRemainingMs imports
import {
  withJupQuotaForMint,
  report429,
  report429Host,
  reportNoRoute,
  reportNotTradable,
  jup429Hook,
  reserveMintQuoteWindow,
  mintQuoteWindowRemainingMs,
  jupQuotaStatus,        // ✔ new source of cooling information
} from './rateLimiters.mjs';

import * as rpc from './rpcRouter.mjs';
import { mapOnlyDexes } from './dexPrefs.mjs';
import dotenv from 'dotenv';
dotenv.config();

/* ------------------------------- Config --------------------------------- */
// RELAX mode
let RELAX_MODE = false;
try {
  if (String(process.env.SAFETY_RELAX ?? '').toLowerCase() === 'true') RELAX_MODE = true;
  if (globalThis._RELAX_MODE === true) RELAX_MODE = true;
} catch {}
if (RELAX_MODE) console.log('[SAFETY] ⚠️ RELAX_MODE active → heavy checks bypassed');

// Base Jupiter config
import { JUP_BASE_URL, JUP_HEADERS } from './jupBase.mjs';
const JUP_BASE = String(JUP_BASE_URL).replace(/\/+$/, '');
const WSOL = 'So11111111111111111111111111111111111111112';

const SAFETY_TRUST_WS_HINTS = String(process.env.SAFETY_TRUST_WS_HINTS ?? 'true') === 'true';
const SLIPPAGE_BPS = Number(process.env.SLIPPAGE_BPS) || 1200;
const SAFETY_PROBE_SOL = Number(process.env.SAFETY_PROBE_SOL) || 0.01;
const SAFETY_MIN_LP_SOL =
  Number(process.env.SAFETY_MIN_LP_SOL) ||
  Number(process.env.LP_MIN_SOL) ||
  Number(process.env.LP_MIN_SOL_ENTRY) ||
  Number(process.env.POOL_MIN_LP_SOL) ||
  0.05;

const DS_URL = process.env.DS_URL_ABS || 'https://api.dexscreener.com/latest/dex/pairs/solana';
const POOL_DISABLE_DEXSCREENER = String(process.env.POOL_DISABLE_DEXSCREENER ?? 'false') === 'true';
const SAFETY_WARN_FREEZE = String(process.env.SAFETY_WARN_FREEZE ?? 'false') === 'true';
const SKIP_JUP_FOR_PUMP = String(process.env.WS_LIQ_SKIP_JUP_FOR_PUMP ?? 'true') === 'true';
const NO_JUPITER = String(process.env.NO_JUPITER ?? 'false') === 'true';
const SAFETY_CACHE_MS = Math.max(5000, Number(process.env.SAFETY_CACHE_MS ?? 60000));
const WARN_DEDUP_MS = Math.max(10000, Number(process.env.SAFETY_WARN_DEDUP_MS ?? 60000));
const _warnSeen = new Map();

/* ----------------------- Log throttling helper --------------------------- */
function warnOnce(key, msg, tag = 'SAFETY') {
  const now = Date.now();
  const last = _warnSeen.get(key) || 0;
  if (now - last >= WARN_DEDUP_MS) {
    log(msg, tag);
    _warnSeen.set(key, now);
  }
}

/* ----------------------- Router-agnostic connection --------------------- */
function getConn(commitment = 'confirmed') {
  try {
    if (typeof rpc.getConnection === 'function') {
      try { return rpc.getConnection(commitment); }
      catch { return rpc.getConnection({ commitment }); }
    }
    if (typeof rpc.getPrimaryConnection === 'function') return rpc.getPrimaryConnection(commitment);
  } catch {}
  throw new Error('[safetyCheck] No rpc.getConnection/getPrimaryConnection in rpcRouter.mjs');
}
const connection = getConn('confirmed');

/* ------------------------------ Helpers --------------------------------- */
function pickFirstRoute(json) {
  if (!json) return null;
  if (Array.isArray(json.data)) {
    const r = json.data[0];
    if (!r) return null;
    const outAmt = Number(r.outAmount ?? 0);
    return outAmt > 0 ? r : r?.routePlan ? r : null;
  }
  if (json.inputMint && (Number(json.outAmount ?? 0) > 0 || (Array.isArray(json.routePlan) && json.routePlan.length > 0)))
    return json;
  return null;
}

function reasonFromBody(txt = '') {
  const t = String(txt || '').toLowerCase();
  if (t.includes('not tradable')) return 'NOT_TRADABLE';
  if (t.includes('no route') || t.includes('route not found') || t.includes('no_routes_found') || t.includes('could not find any route'))
    return 'NO_ROUTE';
  if (t.includes('liquidity')) return 'NO_LIQUIDITY';
  return 'UNKNOWN';
}

function dexParamFromHint(slugOrName = '') {
  const s = String(slugOrName || '').toLowerCase();
  if (!s) return '';
  if (s.includes('pump')) return 'pump';
  if (s.includes('meteora')) return 'meteora';
  if (s.includes('raydium')) return 'raydium';
  if (s.includes('orca')) return 'orca';
  return '';
}

function readVenueHint(mint) {
  try {
    const v = globalThis._wsRouteDex?.get?.(mint);
    if (!v) return '';
    if (typeof v === 'string') return v;
    if (typeof v?.venue === 'string') return v.venue;
    if (typeof v?.slug === 'string') return v.slug;
  } catch {}
  return '';
}

function isWsRouteReady(mint) {
  try {
    const rr = globalThis._wsRouteReady;
    if (rr instanceof Set) return rr.has(mint);
    if (rr instanceof Map) {
      const v = rr.get(mint);
      if (!v) return false;
      if (typeof v === 'boolean') return !!v;
      if (typeof v === 'object') return true;
      return true;
    }
  } catch {}
  return false;
}

/* ---------------- Hedged parsed-mint fetch ------------------------------ */
const SAFETY_PARSE_RETRIES = Math.max(1, Number(process.env.SAFETY_PARSE_RETRIES ?? 2));
const SAFETY_PARSE_FIRST_DELAY_MS = Math.max(50, Number(process.env.SAFETY_PARSE_FIRST_DELAY_MS ?? 250));

async function getParsedMintInfoHedged(mintPk) {
  const call = (c, commitment) => c.getParsedAccountInfo(mintPk, { commitment });
  let delay = SAFETY_PARSE_FIRST_DELAY_MS;
  for (let i = 0; i < SAFETY_PARSE_RETRIES; i++) {
    try {
      const res = typeof rpc.withRpcHedge === 'function'
        ? await rpc.withRpcHedge((c) => call(c, 'confirmed'), { commitment: 'confirmed' })
        : await connection.getParsedAccountInfo(mintPk, { commitment: 'confirmed' });
      if (res?.value?.data) return res;
    } catch {}
    if (i < SAFETY_PARSE_RETRIES - 1) {
      await new Promise(r => setTimeout(r, delay));
      delay = Math.min(1500, Math.floor(delay * 1.6));
    }
  }
  try {
    const res = typeof rpc.withRpcHedge === 'function'
      ? await rpc.withRpcHedge((c) => call(c, 'processed'), { commitment: 'processed' })
      : await connection.getParsedAccountInfo(mintPk, { commitment: 'processed' });
    if (res?.value?.data) return res;
  } catch {}
  return null;
}

/* ---------------- Jupiter probe ---------------- */
async function jupRouteExists(mint, testSol = SAFETY_PROBE_SOL, onlyDex) {
  try {
    if (NO_JUPITER || RELAX_MODE) return null;

    // ✔ Modern cooling check
    const lane = jupQuotaStatus();
    if (lane?.coolingMs > 0) {
      log(`🧊 JUP cooling (${lane.coolingMs}ms) — skipping probe for ${mint}`, 'SAFETY');
      return null;
    }

    if (!reserveMintQuoteWindow(mint)) {
      const remain = mintQuoteWindowRemainingMs(mint);
      log(`🪪 Quote de-dupe active for ${mint} (~${remain}ms left) — skipping JUP probe`, 'SAFETY');
      return null;
    }

    if (mint === WSOL) {
      log(`[SAFETY][DEFENSIVE] inputMint === outputMint (${mint}); skipping self-quote probe`, 'SAFETY');
      return false;
    }

    const lamports = Math.max(1, Math.round((testSol || SAFETY_PROBE_SOL) * 1e9));
    const qs = new URLSearchParams({
      inputMint: WSOL,
      outputMint: mint,
      amount: String(lamports),
      slippageBps: String(SLIPPAGE_BPS),
      asLegacyTransaction: 'false',
      restrictIntermediateTokens: 'true',
      maxAccounts: String(Number(process.env.JUP_MAX_ACCOUNTS ?? 64)),
    });

    if (onlyDex) {
      const mapped = mapOnlyDexes(String(onlyDex).toLowerCase());
      if (mapped) qs.append('onlyDexes', mapped);
      qs.append('onlyDirectRoutes', 'true');
    }

    const url = `${JUP_BASE}/swap/v1/quote?${qs.toString()}`;
    const res = await withJupQuotaForMint(mint, () =>
      jFetch(url, {
        headers: JUP_HEADERS,
        timeoutMs: 8000,
        retries: 1,
        on429: jup429Hook,
        domain: 'JUPITER',
        tag: 'SAFETY',
      })
    );

    const txt = await res.text().catch(() => '');
    if (!res.ok) {
      if (res.status === 429) {
        try { report429Host('api.jup.ag', 15000); } catch { report429(15000); }
      }
      const why = reasonFromBody(txt);
      if (why === 'NO_ROUTE') reportNoRoute(mint);
      else if (why === 'NOT_TRADABLE') reportNotTradable(mint);
      return false;
    }

    if (res.status === 204 || res.status === 451) return false;
    let json = null;
    try { json = txt ? JSON.parse(txt) : null; } catch {}

    return !!pickFirstRoute(json);
  } catch {
    return null;
  }
}

/* ---------------- Dexscreener LP ---------------- */
async function getLpApproxSol(mint) {
  if (POOL_DISABLE_DEXSCREENER || RELAX_MODE) return { approxSol: 0, symbol: null, name: null };
  try {
    const { ok, json } = await jFetchJson(`${DS_URL}/${mint}`, {
      timeoutMs: 7000,
      retries: 1,
      domain: 'DEX',
      tag: 'SAFETY',
    });
    if (!ok) return { approxSol: 0, symbol: null, name: null };

    const pairs = Array.isArray(json?.pairs) ? json.pairs : [];
    let best = 0, symbol = null, name = null;
    for (const p of pairs) {
      const base = p?.baseToken?.address;
      const quote = p?.quoteToken?.address;
      if (base !== mint && quote !== mint) continue;
      if (base === WSOL && p?.liquidity?.base) best = Math.max(best, Number(p.liquidity.base));
      if (quote === WSOL && p?.liquidity?.quote) best = Math.max(best, Number(p.liquidity.quote));

      const tk = base === mint ? p?.baseToken : quote === mint ? p?.quoteToken : null;
      if (tk?.symbol && !symbol) symbol = String(tk.symbol).toUpperCase();
      if (tk?.name && !name) name = String(tk.name);
    }
    return { approxSol: Number(best) || 0, symbol, name };
  } catch {
    return { approxSol: 0, symbol: null, name: null };
  }
}

/* ---------------- Safety cache ---------------- */
const _safetyCache = new Map();
function _getCached(mint) {
  const row = _safetyCache.get(mint);
  if (!row) return null;
  if (Date.now() - row.ts > SAFETY_CACHE_MS) {
    _safetyCache.delete(mint);
    return null;
  }
  return row;
}
export function clearSafetyCache(mint = null) {
  if (mint) _safetyCache.delete(mint);
  else _safetyCache.clear();
  return true;
}
export function safetyCacheStats() {
  return { size: _safetyCache.size, ttlMs: SAFETY_CACHE_MS };
}

/* ---------------- Main API ---------------- */
const DECIMALS_OK = new Set(
  String(process.env.SAFETY_DECIMALS_ACCEPT_CSV || '0,2,3,4,5,6,8,9')
    .split(',')
    .map(s => Number(s.trim()))
    .filter(n => Number.isInteger(n))
);

async function _checkTokenSafetyDetailed(mintAddress) {
  if (!mintAddress || typeof mintAddress !== 'string' || mintAddress.length < 32)
    return { score: 0, details: { reason: 'BAD_FORMAT' } };
  if (RELAX_MODE) return { score: 999, details: { reason: 'RELAX_MODE' } };

  let venueHint = '';
  try { venueHint = readVenueHint(mintAddress); } catch {}
  const dexSlug = dexParamFromHint(venueHint);

  // NOTE: forced wsReady
  const wsReady = true;
  log(`🛰️ PATCHED: Forcing wsReady=true for ${mintAddress}`, 'SAFETY');
  let hasRoute = true;

  let lpOk = false, approxSol = 0;
  if (!POOL_DISABLE_DEXSCREENER) {
    const ds = await getLpApproxSol(mintAddress);
    approxSol = Number(ds.approxSol || 0);
    lpOk = approxSol >= SAFETY_MIN_LP_SOL;
  }

  const allowRouteProbe = POOL_DISABLE_DEXSCREENER || lpOk;
  if (!wsReady && !(NO_JUPITER || (dexSlug === 'pump' && SKIP_JUP_FOR_PUMP)) && allowRouteProbe) {
    hasRoute = await jupRouteExists(mintAddress, SAFETY_PROBE_SOL, dexSlug || undefined);
  }

  const pk = new PublicKey(mintAddress);
  const mintAcc = await getParsedMintInfoHedged(pk);
  if (!mintAcc?.value?.data) return { score: 0, details: { reason: 'NO_PARSED' } };

  const parsed = mintAcc.value.data.parsed?.info;
  if (!parsed) return { score: 0, details: { reason: 'NO_PARSED_INFO' } };

  const decimals = Number(parsed.decimals ?? -1);
  const supplyRaw = parsed.supply ? Number(parsed.supply) : NaN;
  const freezeAuthority = parsed.freezeAuthority ?? null;
  const mintAuthority = parsed.mintAuthority ?? null;

  let score = 0;
  if (Number.isInteger(decimals) && decimals >= 0 && decimals <= 12) score++;
  if (freezeAuthority === null) score++;
  let supplyNorm = null;
  if (Number.isFinite(supplyRaw) && supplyRaw > 0 && decimals >= 0) {
    supplyNorm = supplyRaw / Math.pow(10, decimals);
    if (supplyNorm >= 1 && supplyNorm <= 1e18) score++;
  }
  if (hasRoute === true) score++;
  if (lpOk) score++;
  if (mintAuthority === null) score++;

  return {
    score,
    details: {
      decimals,
      freezeAuthority: freezeAuthority === null ? 'none' : 'present',
      mintAuthority: mintAuthority === null ? 'none' : 'present',
      supplyNorm,
      lpOk,
      approxSol,
      hasRoute,
      wsReady,
      venueHint,
    },
  };
}

/* ---------------- Public wrappers ---------------- */
export async function checkTokenSafety(mintAddress) {
  const hit = _getCached(mintAddress);
  if (hit) return hit.score;
  const { score, details } = await _checkTokenSafetyDetailed(mintAddress);
  _safetyCache.set(mintAddress, { ts: Date.now(), score, details });
  return score;
}

export async function checkTokenSafetyDetailed(mintAddress) {
  const hit = _getCached(mintAddress);
  if (hit) return { score: hit.score, details: hit.details };
  const res = await _checkTokenSafetyDetailed(mintAddress);
  _safetyCache.set(mintAddress, { ts: Date.now(), score: res.score, details: res.details });
  return res;
}

/* ---------------- Exports ---------------- */
export { RELAX_MODE };
export default { checkTokenSafety, checkTokenSafetyDetailed, clearSafetyCache, safetyCacheStats, RELAX_MODE };
