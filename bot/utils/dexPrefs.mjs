// File: bot/utils/dexPrefs.mjs
// Shared DEX helpers for buy/sell/probes.
// - Normalizes env + overrides into Jupiter v6 `restrictDexes` / `onlyDexes`
// - Respects live `globalThis.strategyOverrides` on both BUY and SELL paths
// - Understands "Meteora DLMM" coupling and Pump/Meteora/Raydium/Orca slugs
//
// Exports:
//   normDex(slug)
//   restrictDexesFromSlug(slug)
//   jupOnlyDexesParam(input)
//   getBuyVenuePreference()
//   getSellVenuePreference()
//   restrictDexesForMint(mint)
//   restrictDexesForSell(mint?)
//   firstSellVenueSlug()
//   sellOnlyDexesParam()
//   buyOnlyDexesParamForMint(mint)
//   applyOnlyDexesFlags(qs, input)
//   dsFetchTokenPairs(mint) / dsFetchPairs(mint)
//   mapOnlyDexes (passthrough for other modules)
//   DEX_ALLOWLIST, DEX_DENYLIST
//
// Notes:
// - Uses env-configurable Dexscreener endpoints with browser-like headers
// - Filters strictly to Solana chain (DS_CHAIN; default “solana”)
// - Requires WSOL quote by default; or (if configured) allows USDC/WSOL
// - Honors JUP_MAX_ACCOUNTS in applyOnlyDexesFlags

import dotenv from 'dotenv';
dotenv.config();

import { jFetchJson } from './http.mjs';
import { log } from './logger.mjs';

// Prefer the v6 client’s mapping; fall back to venueRouter if present
let mapOnlyDexes = (x) => String(x ?? '');
try { ({ mapOnlyDexes } = await import('./jupClient.mjs')); } catch {}
try { if (mapOnlyDexes === undefined || mapOnlyDexes === null) ({ mapOnlyDexes } = await import('./venueRouter.mjs')); } catch {}
export { mapOnlyDexes };

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

// Endpoints (env override; URLs are trimmed)
const DS_CHAIN       = (process.env.DS_CHAIN || 'solana').toLowerCase();
const DS_BASE_TOKENS = String(process.env.DS_URL_TOKENS || 'https://api.dexscreener.com/latest/dex/tokens').replace(/\/+$/, '');
const DS_BASE_PAIRS  = String(process.env.DS_URL_PAIRS  || 'https://api.dexscreener.com/latest/dex/pairs').replace(/\/+$/, '');

// Tunables
const DS_TIMEOUT_MS          = Number(process.env.DS_TIMEOUT_MS ?? 6000);
const DS_ONLY_SOL_QUOTE      = String(process.env.DS_ONLY_SOL_QUOTE ?? 'true') === 'true'; // require WSOL quote
const DS_REQUIRE_SOL_OR_USDC = String(process.env.DS_REQUIRE_SOL_OR_USDC ?? 'true') === 'true';
const DS_ONLY_TOP_N          = Number(process.env.DS_ONLY_TOP_N ?? 6);

const DS_ALLOWLIST_RAW = (process.env.DS_ALLOWLIST ?? 'Raydium,Orca,Meteora,Meteora DLMM,Pump')
  .split(',').map(s => s.trim()).filter(Boolean);
const DS_DENYLIST_RAW  = (process.env.DS_DENYLIST ?? '')
  .split(',').map(s => s.trim()).filter(Boolean);

// Browser-like headers (DS is friendlier with these)
const DS_HEADERS = {
  accept: 'application/json',
  origin: 'https://dexscreener.com',
  'user-agent': 'Mozilla/5.0',
};

// Normalize common dexId spellings from Dexscreener
function _normalizeDexId(s) {
  if (!s) return '';
  const x = s.toLowerCase();
  if (x.includes('meteora')) return 'Meteora DLMM';
  if (x.includes('raydium')) return 'Raydium';
  if (x.includes('orca'))    return 'Orca';
  if (x.includes('pump'))    return 'Pump';
  if (x.includes('lifinity') || x.includes('lfinity')) return 'Lifinity';
  return s;
}

const DEX_ALLOWLIST = new Set(DS_ALLOWLIST_RAW.map(_normalizeDexId));
const DEX_DENYLIST  = new Set(DS_DENYLIST_RAW.map(_normalizeDexId));
export { DEX_ALLOWLIST, DEX_DENYLIST }; // exposed for introspection

function _keepPair(p, baseMint) {
  if (!p) return false;

  // Chain filter (safety)
  const chainId = (p.chainId || '').toLowerCase();
  if (chainId && chainId !== DS_CHAIN) return false;

  const dexId = _normalizeDexId(p.dexId || '');
  if (DEX_DENYLIST.has(dexId)) return false;
  if (DEX_ALLOWLIST.size && !DEX_ALLOWLIST.has(dexId)) return false;

  const baseAddr  = p?.baseToken?.address || '';
  const quoteAddr = p?.quoteToken?.address || '';

  // Ensure mint is part of the pair (Dexscreener sometimes flips base/quote)
  const involved = baseAddr === baseMint || quoteAddr === baseMint;
  if (!involved) return false;

  // Quote requirements
  const hasWSOL = (baseAddr === WSOL || quoteAddr === WSOL);
  const hasUSDC = (baseAddr === USDC || quoteAddr === USDC);

  if (DS_ONLY_SOL_QUOTE) {
    if (!hasWSOL) return false;
  } else if (DS_REQUIRE_SOL_OR_USDC) {
    if (!(hasWSOL || hasUSDC)) return false;
  }

  return true;
}

function _normalizePair(p) {
  return {
    pairAddress: p?.pairAddress || '',
    dexId: _normalizeDexId(p?.dexId || ''),
    chainId: p?.chainId || 'solana',
    baseToken: {
      address: p?.baseToken?.address || '',
      symbol:  p?.baseToken?.symbol  || '',
    },
    quoteToken: {
      address: p?.quoteToken?.address || '',
      symbol:  p?.quoteToken?.symbol  || '',
    },
    liquidity: {
      usd:   Number(p?.liquidity?.usd   ?? 0),
      base:  Number(p?.liquidity?.base  ?? 0),
      quote: Number(p?.liquidity?.quote ?? 0),
    },
    priceUsd: p?.priceUsd ? Number(p.priceUsd) : null,
    fdv:      p?.fdv      ? Number(p.fdv)      : null,
    volume: {
      m5:  Number(p?.volume?.m5  ?? 0),
      h1:  Number(p?.volume?.h1  ?? 0),
      h24: Number(p?.volume?.h24 ?? 0),
    },
    _raw: p,
  };
}

function _rank(a, b) {
  // Sort: WSOL quote first → higher WSOL-side liq → higher 1h volume
  const aW = a.quoteToken.address === WSOL ? 1 : 0;
  const bW = b.quoteToken.address === WSOL ? 1 : 0;
  if (bW !== aW) return bW - aW;

  const aL = a.liquidity.quote || a.liquidity.usd || 0;
  const bL = b.liquidity.quote || b.liquidity.usd || 0;
  if (bL !== aL) return bL - aL;

  const aV = a.volume.h1 || 0;
  const bV = b.volume.h1 || 0;
  return bV - aV;
}

/**
 * Fetch Dexscreener pairs for a mint, filtered + sorted for early trades.
 * Tries `/tokens/{mint}` first, then falls back to `/pairs/{chain}/{mint}`.
 * @param {string} mint
 * @returns {Promise<Array>} simplified pair objects
 */
export async function dsFetchTokenPairs(mint) {
  if (!mint || typeof mint !== 'string') {
    log(`[dexPrefs] ⚠️ dsFetchTokenPairs called with invalid mint: ${mint}`, 'DEX');
    return [];
  }

  const urls = [
    `${DS_BASE_TOKENS}/${encodeURIComponent(mint)}`,
    `${DS_BASE_PAIRS}/${encodeURIComponent(DS_CHAIN)}/${encodeURIComponent(mint)}`,
  ];

  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    try {
      const { ok, status, json } = await jFetchJson(url, {
        timeout: DS_TIMEOUT_MS,
        headers: DS_HEADERS,
        tag: 'DEXPREFS',
        domain: 'DEX',
        retries: 1,
      });

      if (!ok) {
        log(`[dexPrefs] 🛰️ Dexscreener ${status} for ${mint} @ ${url}`, 'DEX');
        continue;
      }

      const rawPairs = Array.isArray(json?.pairs) ? json.pairs : [];
      if (!rawPairs.length) {
        log(`[dexPrefs] 🛰️ No Dexscreener pairs for ${mint} @ ${url}`, 'DEX');
        continue;
      }

      let filtered = rawPairs.filter(p => _keepPair(p, mint)).map(_normalizePair);
      filtered.sort(_rank);
      if (DS_ONLY_TOP_N > 0 && filtered.length > DS_ONLY_TOP_N) {
        filtered = filtered.slice(0, DS_ONLY_TOP_N);
      }

      if (filtered.length) return filtered;
    } catch (err) {
      const msg = (err && (err.message || String(err))) || 'unknown';
      log(`[dexPrefs] ❌ Dexscreener fetch failed for ${mint} @ ${url}: ${msg}`, 'DEX');
      // try next URL
    }
  }

  return [];
}

// Back-compat alias some modules may use
export const dsFetchPairs = dsFetchTokenPairs;

// ───────────────────────────── Jupiter helpers ────────────────────────────

// Canonical Jupiter v6 names (Meteora requires DLMM pair too)
const JUP_CANON = {
  pump:    ['Pump'],
  meteora: ['Meteora', 'Meteora DLMM'],
  raydium: ['Raydium'],
  orca:    ['Orca'],
};

/** Normalize any user/env slug to our internal key. */
export function normDex(d) {
  const x = String(d || '').trim().toLowerCase();
  if (!x) return '';
  if (x.includes('pump'))    return 'pump';
  if (x.includes('meteora')) return 'meteora';
  if (x.includes('raydium')) return 'raydium';
  if (x.includes('orca'))    return 'orca';
  return x;
}

/** Map a single slug → Jupiter `restrictDexes` array (canonical). */
export function restrictDexesFromSlug(slug) {
  const n = normDex(slug);
  return JUP_CANON[n] ? [...JUP_CANON[n]] : undefined;
}

/**
 * Build a Jupiter v6 `onlyDexes` string from:
 *  - a slug like "pump"/"meteora"/"raydium"/"orca"
 *  - an array of slugs/canonical names (de-duped + canonicalized)
 */
export function jupOnlyDexesParam(input) {
  if (!input) return '';
  // Single string slug or CSV of canonical names/slugs
  if (typeof input === 'string') {
    if (input.includes(',') || /Meteora|Raydium|Orca|Pump/i.test(input)) {
      const set = new Set();
      for (const item of input.split(',').map(s => s.trim()).filter(Boolean)) {
        const n = normDex(item);
        if (JUP_CANON[n]) JUP_CANON[n].forEach(v => set.add(v));
        else set.add(item);
      }
      return Array.from(set).join(',');
    }
    const arr = restrictDexesFromSlug(input);
    return arr ? arr.join(',') : '';
  }

  if (Array.isArray(input)) {
    const set = new Set();
    for (const item of input) {
      const s = String(item || '').trim();
      if (!s) continue;
      const n = normDex(s);
      if (JUP_CANON[n]) JUP_CANON[n].forEach(v => set.add(v));
      else set.add(s);
    }
    return Array.from(set).join(',');
  }
  return '';
}

function splitCsv(s) {
  return String(s || '')
    .split(',')
    .map(x => x.trim())
    .filter(Boolean);
}

function uniquePreserveOrder(arr) {
  const seen = new Set();
  const out = [];
  for (const v of arr) {
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

/** Preference list used for BUY attempts (normalized slugs). */
export function getBuyVenuePreference() {
  const override = globalThis?.strategyOverrides?.BUY_VENUE_PREFERENCE; // e.g. "pump,meteora,raydium"
  const raw =
    (typeof override === 'string' && override) ||
    process.env.BUY_VENUE_PREFERENCE ||
    process.env.WS_LIQ_DEX_ALLOWLIST ||
    process.env.POOL_DEX_ALLOWLIST ||
    'pump, meteora, raydium';

  const list = splitCsv(raw).map(normDex).filter(Boolean);
  return uniquePreserveOrder(list);
}

/** Preference list for SELL operations (normalized slugs). */
export function getSellVenuePreference() {
  const override = globalThis?.strategyOverrides?.SELL_VENUE_PREFERENCE; // e.g. "meteora,raydium"
  const raw =
    (typeof override === 'string' && override) ||
    process.env.SELL_VENUE_PREFERENCE ||
    process.env.SELL_ONLY_DEXES ||            // backward-compat
    process.env.POOL_DEX_ALLOWLIST ||
    'meteora, raydium, pump';

  const list = splitCsv(raw).map(normDex).filter(Boolean);
  return uniquePreserveOrder(list);
}

/**
 * Returns a `restrictDexes` array for Jupiter swap/quote for a given mint (BUY path).
 * - Prefers global route hint from wsLiqProbe (globalThis._wsRouteDex)
 * - Otherwise uses configured BUY preference order.
 */
export function restrictDexesForMint(mint) {
  try {
    const hint = globalThis._wsRouteDex?.get?.(mint); // 'General'|'Pump'|'Meteora'|'Raydium'|'Orca'
    if (hint && String(hint).toLowerCase() !== 'general') {
      const r = restrictDexesFromSlug(hint);
      if (r?.length) return r;
    }
  } catch {}
  for (const slug of getBuyVenuePreference()) {
    const r = restrictDexesFromSlug(slug);
    if (r?.length) return r;
  }
  return undefined;
}

/**
 * SELL-side restrictDexes preference.
 * - If a hint exists for this mint, it wins (unless 'General')
 * - Otherwise, follow SELL preference order
 */
export function restrictDexesForSell(mint) {
  try {
    const hint = globalThis._wsRouteDex?.get?.(mint);
    if (hint && String(hint).toLowerCase() !== 'general') {
      const r = restrictDexesFromSlug(hint);
      if (r?.length) return r;
    }
  } catch {}
  for (const slug of getSellVenuePreference()) {
    const r = restrictDexesFromSlug(slug);
    if (r?.length) return r;
  }
  return undefined;
}

/** Convenience: pick first preferred venue (slug) for selling. */
export function firstSellVenueSlug() {
  const pref = getSellVenuePreference();
  return pref.length ? pref[0] : '';
}

/** Convenience: onlyDexes string for selling based on SELL preference. */
export function sellOnlyDexesParam() {
  const first = firstSellVenueSlug();
  return jupOnlyDexesParam(first);
}

/** Convenience: onlyDexes string for BUY for a specific mint (hint-aware). */
export function buyOnlyDexesParamForMint(mint) {
  const r = restrictDexesForMint(mint);
  return jupOnlyDexesParam(r || '');
}

/**
 * Apply common Jupiter flags along with onlyDexes to a URLSearchParams.
 * Usage:
 *   const qs = new URLSearchParams({...});
 *   applyOnlyDexesFlags(qs, restrictDexesForMint(mint)); // or a slug like 'meteora'
 */
export function applyOnlyDexesFlags(qs, input) {
  const od = jupOnlyDexesParam(input);
  if (od) qs.append('onlyDexes', od);
  // Recommended low-risk flags for snipers
  qs.append('onlyDirectRoutes', 'true');
  qs.append('restrictIntermediateTokens', 'true');
  qs.append('maxAccounts', String(process.env.JUP_MAX_ACCOUNTS ?? 64));
}
