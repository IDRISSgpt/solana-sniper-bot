// File: bot/utils/jupBase.mjs
// Unified Jupiter base + headers + helpers
// 2025-10-31 Clean Pro+Lite version
// - Removed deprecated quote-api.jup.ag
// - Defaults to api.jup.ag with lite-api fallback
// - Consistent header casing + simplified key logic
// - Retains multi-key rotation + telemetry

import dotenv from 'dotenv';
dotenv.config();

import { JUP_KEYS, getActiveJupTier } from './env.mjs';

/* -------------------------------------------------------------------------- */
/* Base URLs                                                                  */
/* -------------------------------------------------------------------------- */
const _rawBase =
  (process.env.JUP_BASE_URL ||
   process.env.JUP_V6_BASE_URL ||
   process.env.JUP_API_BASE ||
   '').trim();

export const JUP_BASE_URL = (_rawBase || 'https://api.jup.ag').replace(/\/+$/, '');
export const JUP_PRO_BASE   = 'https://api.jup.ag';
export const JUP_LITE_BASE  = 'https://lite-api.jup.ag';
export const JUP_ULTRA_BASE = 'https://api.jup.ag/ultra';

export const JUP_TOKENS_BASE =
  (process.env.JUP_TOKENS_BASE_URL || 'https://lite-api.jup.ag/tokens/v2').replace(/\/+$/, '');
export const JUP_PRICE_BASE =
  (process.env.JUP_PRICE_BASE_URL  || 'https://lite-api.jup.ag/price/v3').replace(/\/+$/, '');

/* -------------------------------------------------------------------------- */
/* Tier detection                                                             */
/* -------------------------------------------------------------------------- */
function parseBase(u) {
  try {
    const url = new URL(u);
    return { host: url.host.toLowerCase(), path: url.pathname.replace(/\/+$/, '').toLowerCase() };
  } catch {
    return { host: '', path: '' };
  }
}
const _bp = parseBase(JUP_BASE_URL);
const IS_LITE_HOST  = _bp.host === 'lite-api.jup.ag';
const IS_ULTRA_BASE = _bp.host.endsWith('api.jup.ag') && _bp.path.startsWith('/ultra');
const IS_PRO_HOST   = _bp.host.endsWith('api.jup.ag') && !IS_ULTRA_BASE && !IS_LITE_HOST;

export function jupTier() {
  if (IS_ULTRA_BASE) return 'ULTRA';
  if (IS_PRO_HOST)   return 'PRO';
  return 'LITE';
}
export const JUP_TIER = jupTier();

/* -------------------------------------------------------------------------- */
/* Canonical paths                                                            */
/* -------------------------------------------------------------------------- */
const QUOTE_PATH_CANON = '/swap/v1/quote';
const SWAP_PATH_CANON  = '/swap/v1/swap';
export const JUP_QUOTE_PATH = QUOTE_PATH_CANON;
export const JUP_SWAP_PATH  = SWAP_PATH_CANON;

function _normalizePath(p = '') {
  const s = String(p);
  return s.startsWith('/v6/') ? s.replace('/v6/', '/swap/v1/') : s;
}

/* -------------------------------------------------------------------------- */
/* Headers                                                                    */
/* -------------------------------------------------------------------------- */
export const JUP_ACCEPT     = (process.env.JUP_ACCEPT || 'application/json').trim();
export const JUP_ORIGIN     = (process.env.JUP_ORIGIN || 'https://jup.ag').trim();
export const JUP_USER_AGENT = (process.env.JUP_USER_AGENT || 'solana-sniper-bot/1.0 (+https://sniper.local)').trim();
export const JUP_API_KEY    = (process.env.JUP_API_KEY || '').trim();
export const JUP_ACCEPT_LANGUAGE = (process.env.JUP_ACCEPT_LANGUAGE || 'en-US,en;q=0.9').trim();
export const JUP_REFERER    = (process.env.JUP_REFERRER || process.env.JUP_REFERER || 'https://jup.ag/swap/').trim();

let _extra = {};
try {
  if (process.env.JUP_EXTRA_HEADERS_JSON) _extra = JSON.parse(process.env.JUP_EXTRA_HEADERS_JSON);
} catch { _extra = {}; }

/** Pick best available Jupiter key */
function pickJupKey() {
  if (Array.isArray(JUP_KEYS) && JUP_KEYS.length > 0) return JUP_KEYS[0];
  return JUP_API_KEY;
}
const _activeKey = pickJupKey();
const _keyPrefix = _activeKey ? _activeKey.slice(0, 6) : '(none)';

if (!globalThis.__JUP_BASE_LOGGED__) {
  globalThis.__JUP_BASE_LOGGED__ = true;
  console.log(`[jupBase] 🧩 Loaded tier=${getActiveJupTier()} | JUP_TIER=${JUP_TIER} | keyPrefix=${_keyPrefix}`);
}

/* -------------------------------------------------------------------------- */
/* Header builders                                                            */
/* -------------------------------------------------------------------------- */
export const JUP_HEADERS = Object.freeze({
  Accept: JUP_ACCEPT,
  'User-Agent': JUP_USER_AGENT,
  Origin: JUP_ORIGIN,
  ...(JUP_ACCEPT_LANGUAGE ? { 'Accept-Language': JUP_ACCEPT_LANGUAGE } : {}),
  ...(JUP_REFERER ? { 'Referer': JUP_REFERER } : {}),
  ...(_activeKey && !IS_LITE_HOST ? { 'x-api-key': _activeKey } : {}),
  ..._extra,
});

export function makeJupHeaders(overrides = {}) {
  const key = pickJupKey();
  const h = {
    Accept: JUP_ACCEPT,
    'User-Agent': JUP_USER_AGENT,
    Origin: JUP_ORIGIN,
    ...(JUP_ACCEPT_LANGUAGE ? { 'Accept-Language': JUP_ACCEPT_LANGUAGE } : {}),
    ...(JUP_REFERER ? { 'Referer': JUP_REFERER } : {}),
    ...(key && !IS_LITE_HOST ? { 'x-api-key': key } : {}),
    ..._extra,
    ...(overrides || {}),
  };
  if (IS_LITE_HOST && 'x-api-key' in h) delete h['x-api-key'];
  return h;
}

/** 🔁 Apply Jupiter headers to an existing Headers() object. */
export function applyJupHeaders(hdrs) {
  const tier = jupTier();
  const key = pickJupKey();
  hdrs.set('Accept', JUP_ACCEPT);
  hdrs.set('User-Agent', JUP_USER_AGENT);
  hdrs.set('Origin', JUP_ORIGIN);
  if (JUP_REFERER) hdrs.set('Referer', JUP_REFERER);
  if (JUP_ACCEPT_LANGUAGE) hdrs.set('Accept-Language', JUP_ACCEPT_LANGUAGE);
  if (key && tier !== 'LITE') hdrs.set('x-api-key', key);
  return hdrs;
}

/* -------------------------------------------------------------------------- */
/* Telemetry helper                                                           */
/* -------------------------------------------------------------------------- */
export function jupHeadersForTelemetry() {
  return {
    tier: JUP_TIER,
    hasKey: !!pickJupKey(),
    base: JUP_BASE_URL,
  };
}

/* -------------------------------------------------------------------------- */
/* URL helpers                                                                */
/* -------------------------------------------------------------------------- */
function _join(base, p) {
  const b = String(base).replace(/\/+$/, '');
  const norm = _normalizePath(String(p || ''));
  return norm.startsWith('/') ? `${b}${norm}` : `${b}/${norm}`;
}

export function withParams(url, params = {}, baseOverride = null) {
  const u = new URL(_join('', url), 'http://x');
  const qs = new URLSearchParams(u.search);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    qs.set(k, String(v));
  }
  const path = _normalizePath(u.pathname.replace(/^\/+/, ''));
  const base = baseOverride || (url.startsWith('http') ? '' : JUP_BASE_URL);
  const sep = qs.toString() ? `?${qs.toString()}` : '';
  return `${_join(base, path)}${sep}`;
}

export const jupUrl       = (p) => _join(JUP_BASE_URL, p);
export const jupLiteUrl   = (p) => _join(JUP_LITE_BASE, p);
export const jupUltraUrl  = (p) => _join(JUP_ULTRA_BASE, p);
export const jupProUrl    = (p) => _join(JUP_PRO_BASE, p);
export const jupTokensUrl = (p) => _join(JUP_TOKENS_BASE, p);
export const jupPriceUrl  = (p) => _join(JUP_PRICE_BASE, p);

/* -------------------------------------------------------------------------- */
/* Builders                                                                   */
/* -------------------------------------------------------------------------- */
export function buildQuoteUrl(params = {}, baseOverride = null) {
  const {
    inputMint,
    outputMint,
    amount,
    slippageBps,
    swapMode = 'ExactIn',
    asLegacyTransaction = false,
    onlyDirectRoutes = true,
    restrictIntermediateTokens = true,
    onlyDexes,
    maxAccounts = (process.env.JUP_MAX_ACCOUNTS ?? 64),
  } = params;

  const q = {
    inputMint,
    outputMint,
    amount,
    slippageBps,
    swapMode,
    asLegacyTransaction: asLegacyTransaction ? 'true' : 'false',
    onlyDirectRoutes: onlyDirectRoutes ? 'true' : 'false',
    restrictIntermediateTokens: restrictIntermediateTokens ? 'true' : 'false',
    maxAccounts: String(maxAccounts),
    ...(onlyDexes ? { onlyDexes } : {}),
  };

  return withParams(JUP_QUOTE_PATH, q, baseOverride);
}

/* -------------------------------------------------------------------------- */
/* Public endpoint guard (optional)                                           */
/* -------------------------------------------------------------------------- */
export async function jFetch(url, opts = {}) {
  // 🧩 security: optionally block public Jupiter endpoints if env says so
  if (process.env.RPC_BLOCK_PUBLIC && !process.env.ALLOW_JUP_PUBLIC && String(url).includes('quote-api.jup.ag')) {
    console.warn(`[jFetch] 🚫 Blocked public Jupiter call: ${url}`);
    throw new Error('Public Jupiter quote blocked by RPC_BLOCK_PUBLIC');
  }

  const fetchImpl = globalThis.fetch || (await import('node-fetch')).default;

  // Try primary fetch, but if it fails due to network/DNS, try a single fallback
  try {
    const res = await fetchImpl(url, opts);
    return res;
  } catch (err) {
    // Log the reason for the first failure
    console.warn(`[jFetch] ⚠️ Primary fetch failed (${err?.code || err?.message || err}) for ${url}`);

    // If URL looks like the quote-api host, attempt fallback to canonical JUP_BASE_URL
    try {
      const u = new URL(String(url));
      if (u.host.includes('quote-api.jup.ag') || u.host.includes('quote-api')) {
        // build fallback using canonical JUP_BASE_URL while preserving path + query
        const fallback = `${JUP_BASE_URL}${u.pathname}${u.search}`;
        console.warn(`[jFetch] 🔁 Retrying against fallback host: ${fallback}`);
        const res2 = await fetchImpl(fallback, opts);
        return res2;
      }
    } catch (innerErr) {
      console.warn(`[jFetch] ⚠️ Fallback builder failed: ${innerErr?.message || innerErr}`);
    }

    // rethrow original error if fallback not attempted or also failed
    throw err;
  }
}

export function buildSwapUrl(baseOverride = null) {
  return _join(baseOverride || JUP_BASE_URL, JUP_SWAP_PATH);
}
