// File: bot/utils/smartQuote.mjs
// - Fixes USDC mint (official EPjF…; adds USDT const for legacy tether)
// - Uses resilient http.jFetch with keep-alive, retries, and 429 cooldowns
// - Respects global Jupiter token-bucket via withJupQuota (+ Retry-After)
// - Handles v6 quote shapes (array/object) via pickFirstRoute()
// - Optional onlyDexes with proper Meteora DLMM canonicalization
// - Adds onlyDirectRoutes/restrictIntermediateTokens/maxAccounts when onlyDexes set
// - Two-hop fallback via WSOL or USDC when direct route unavailable
// - PATCH: return shape { ok, route, via, legs? } (no throws on no-route)
// - PATCH: optional x-api-key header; prefer shared mapOnlyDexes from dexPrefs.mjs

import dotenv from 'dotenv';
dotenv.config();

import { jFetch } from './http.mjs';
import { withJupQuota, jup429Hook, isJupCooling } from './rateLimiters.mjs';

// Prefer shared canonicalization; fall back to local if module missing.
let mapOnlyDexes = (v) => {
  if (!v) return '';
  const x = String(v).toLowerCase();
  if (x.includes('meteora')) return 'Meteora,Meteora DLMM';
  if (x.includes('pump'))    return 'Pump';
  if (x.includes('raydium')) return 'Raydium';
  if (x.includes('orca'))    return 'Orca';
  return v;
};
try { ({ mapOnlyDexes } = await import('./dexPrefs.mjs')); } catch { /* optional */ }

/* ----------------------------- Constants ----------------------------- */
export const JUP  = process.env.JUP_BASE_URL || 'https://quote-api.jup.ag';
export const SOL  = 'So11111111111111111111111111111111111111112'; // WSOL
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'; // ✅ correct USDC
export const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'; // ✅ legacy USDT

const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS ?? 8000);
const HTTP_RETRIES    = Number(process.env.HTTP_RETRIES ?? 1);

// Jupiter’s edge/CDN is friendlier with browser-like headers.
const JUP_HEADERS = {
  Origin: 'https://jup.ag',
  'User-Agent': 'Mozilla/5.0',
  Accept: 'application/json',
  ...(process.env.JUP_API_KEY ? { 'x-api-key': process.env.JUP_API_KEY } : {}),
};

/* ----------------------------- Utilities ----------------------------- */
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function pickFirstRoute(json) {
  if (!json) return null;

  // { data: [...] } shape
  if (Array.isArray(json.data)) {
    const r = json.data[0];
    if (!r) return null;
    const outAmt = Number(r.outAmount ?? 0);
    return outAmt > 0 ? r : (r.routePlan ? r : null);
  }

  // v6 object shape
  const hasPlan = Array.isArray(json.routePlan) && json.routePlan.length > 0;
  const hasOut  = Number(json.outAmount ?? 0) > 0;
  if (json.inputMint && (hasOut || hasPlan)) return json;

  return null;
}

function buildQuoteURL({
  inputMint,
  outputMint,
  amount,
  slippageBps = 50,
  swapMode = 'ExactIn',
  onlyDexes,
}) {
  const qs = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(Math.floor(Number(amount))), // ensure integer lamports
    slippageBps: String(slippageBps),
    swapMode,
  });

  if (onlyDexes) {
    const dexStr = mapOnlyDexes(onlyDexes);
    if (dexStr) qs.append('onlyDexes', dexStr);
    // Early pools benefit from tighter route constraints
    qs.append('onlyDirectRoutes', 'true');
    qs.append('restrictIntermediateTokens', 'true');
    qs.append('maxAccounts', String(Number(process.env.JUP_MAX_ACCOUNTS ?? 64)));
    // harmless on quote, aligns with other modules
    qs.append('asLegacyTransaction', 'false');
  }

  return `${JUP}/v6/quote?${qs.toString()}`;
}

/* ------------------------------ Core quote ------------------------------ */
export async function jupQuote({
  inputMint,
  outputMint,
  amount,
  slippageBps = 50,
  swapMode = 'ExactIn',
  onlyDexes,
}) {
  if (!inputMint || !outputMint) throw new Error('Bad input/output mint');
  if (!Number.isFinite(Number(amount)) || Number(amount) <= 0) throw new Error('Bad amount');

  const url = buildQuoteURL({ inputMint, outputMint, amount, slippageBps, swapMode, onlyDexes });

  if (isJupCooling()) await sleep(200);

  const res = await withJupQuota(() =>
    jFetch(url, {
      headers: JUP_HEADERS,
      timeout: HTTP_TIMEOUT_MS,
      retries: HTTP_RETRIES,
      on429: jup429Hook,
    })
  );

  const text = await res.text().catch(() => '');
  if (!res.ok) {
    // Preserve classic message for upstream regex checks
    if (res.status === 400 && /could not find any route/i.test(text)) {
      const err = new Error('Could not find any route');
      err.status = 400;
      throw err;
    }
    const err = new Error(text || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { throw new Error('Bad JSON from JUP'); }

  const route = pickFirstRoute(json);
  if (!route) {
    const err = new Error('Could not find any route');
    err.status = 400;
    throw err;
  }
  return route;
}

/* ------------------------- Smart wrapper (no-throw) ----------------------- */
/**
 * Try direct route; if no route (400), try 2-hop via WSOL or USDC.
 * Returns: { ok, route?, via?, legs? , reason? }
 */
export async function smartQuote(opts) {
  try {
    const route = await jupQuote(opts);
    return { ok: true, route, via: 'direct' };
  } catch (e1) {
    const msg1 = String(e1?.message || '');
    const status1 = Number(e1?.status || 0);

    // Only fall back on "no route"
    if (!(status1 === 400 && /could not find any route/i.test(msg1))) {
      return { ok: false, reason: status1 === 429 ? 'HTTP_429' : (status1 ? `HTTP_${status1}` : msg1 || 'QUOTE_ERROR') };
    }

    try {
      // prefer WSOL then USDC; skip if identical to input/output
      const viaCand = [SOL, USDC].find(m => m !== opts.inputMint && m !== opts.outputMint);
      if (!viaCand) return { ok: false, reason: 'NO_ROUTE' };

      // leg1: input -> via
      const leg1 = await jupQuote({ ...opts, outputMint: viaCand });
      const amt1 =
        Number(leg1?.outAmount ?? 0) ||
        Number(leg1?.routePlan?.[0]?.swapInfo?.outAmount ?? 0);
      if (!Number.isFinite(amt1) || amt1 <= 0) return { ok: false, reason: 'NO_ROUTE' };

      // leg2: via -> output
      const leg2 = await jupQuote({ ...opts, inputMint: viaCand, amount: Math.floor(amt1) });

      return { ok: true, route: leg2, via: `2hop:${viaCand}`, legs: { leg1, leg2 } };
    } catch (e2) {
      const status2 = Number(e2?.status || 0);
      if (status2 === 429) return { ok: false, reason: 'HTTP_429' };
      if (status2 === 400 && /could not find any route/i.test(String(e2?.message || ''))) {
        return { ok: false, reason: 'NO_ROUTE' };
      }
      return { ok: false, reason: status2 ? `HTTP_${status2}` : String(e2?.message || 'QUOTE_ERROR') };
    }
  }
}

/* -------------------------- Reason normalizer ---------------------------- */
/** Normalize no-route/error reason for callers that expect a string. */
export function explainNoRoute(res) {
  if (!res || typeof res !== 'object') return 'NO_ROUTE';
  if (res.ok && res.route) return '';
  const r = String(res.reason || '').toUpperCase();
  if (!r) return 'NO_ROUTE';
  if (r.includes('NOT TRADABLE')) return 'NOT_TRADABLE';
  if (r.includes('NO_ROUTE')) return 'NO_ROUTE';
  if (r.includes('429')) return 'HTTP_429';
  if (/HTTP_\d+/.test(r)) return r;
  return r;
}

export default { jupQuote, smartQuote, explainNoRoute };
