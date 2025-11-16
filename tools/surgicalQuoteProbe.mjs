#!/usr/bin/env node
// File: bot/tools/surgicalQuoteProbe.mjs
// Minimal Jupiter v6 quote probe (no buy). Great for testing "NOT_TRADABLE"/"NO_ROUTE".
// Patched to use resilient http.jFetch (+headers, retries, 429 hook) and our quota gates.
//
// Usage examples:
//   node bot/tools/surgicalQuoteProbe.mjs <MINT> --spend 0.02 --dex any
//   node bot/tools/surgicalQuoteProbe.mjs <MINT> --spend 0.02 --dex meteora
//   node bot/tools/surgicalQuoteProbe.mjs <MINT> --spend 0.02 --dex pump --slip 1500
//
// Exit codes: 0=route found, 2=no route, 3=not tradable, 4=rate limit, 5=other error.

import '../utils/env.mjs';
import dotenv from 'dotenv';
dotenv.config({ override: true });

import { jFetch } from '../utils/http.mjs';
import {
  withJupQuotaForMint,
  jup429Hook,
  report429,
} from '../utils/rateLimiters.mjs';
import { mapOnlyDexes as canonOnlyDexes } from '../utils/jupClient.mjs';

const EXIT = { OK:0, NO_ROUTE:2, NOT_TRADABLE:3, RATE_LIMIT:4, OTHER:5 };

const BASE = String(process.env.JUP_BASE_URL || process.env.JUP_V6_BASE_URL || 'https://quote-api.jup.ag').replace(/\/+$/, '');
const NO_JUPITER = String(process.env.NO_JUPITER ?? 'false').toLowerCase() === 'true';

const SOL  = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

// Browser-ish headers + optional API key
const H = {
  Origin: 'https://jup.ag',
  'User-Agent': 'Mozilla/5.0',
  Accept: 'application/json',
  ...(process.env.JUP_API_KEY ? { 'x-api-key': process.env.JUP_API_KEY } : {}),
};

// Env-driven HTTP controls (used by http.jFetch)
const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS ?? 8000);
const HTTP_RETRIES    = Math.max(0, Number(process.env.HTTP_RETRIES ?? 1));

/* -------------------------------- CLI --------------------------------- */

function usage() {
  console.error('Usage: node bot/tools/surgicalQuoteProbe.mjs <MINT> --spend 0.02 [--dex any|pump|meteora|raydium|orca] [--slip BPS]');
}

function toLamports(sol) {
  const n = Number(sol);
  if (!Number.isFinite(n) || n <= 0) throw new Error('Bad --spend value');
  return Math.floor(n * 1e9);
}

function parseArgs() {
  const [, , mintLike, ...rest] = process.argv;
  if (!mintLike) {
    usage();
    process.exit(EXIT.OTHER);
  }
  const opts = { spendSol: 0.02, dex: 'any', slip: 1000, mint: String(mintLike) };
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    const v = rest[i + 1];
    if (k === '--spend') { opts.spendSol = Number(v); i++; }
    else if (k === '--dex') { opts.dex = String(v); i++; }
    else if (k === '--slip' || k === '--slippage' || k === '--slippageBps') { opts.slip = Number(v); i++; }
  }
  return opts;
}

/* ----------------------------- Helpers -------------------------------- */

function firstRoute(json) {
  if (!json) return null;
  // v5-like: { data: [...] }
  if (Array.isArray(json.data)) {
    const r = json.data[0];
    if (!r) return null;
    const outAmt = Number(r?.outAmount ?? 0);
    return outAmt > 0 ? r : (Array.isArray(r?.routePlan) && r.routePlan.length ? r : null);
  }
  // v6 single object
  if (
    json.inputMint &&
    (Number(json.outAmount ?? 0) > 0 || (Array.isArray(json.routePlan) && json.routePlan.length > 0))
  ) {
    return json;
  }
  return null;
}

function labelsFromRoute(r) {
  try {
    return (r?.routePlan || [])
      .map(p => p?.swapInfo?.label || p?.label || '')
      .filter(Boolean)
      .join(' > ');
  } catch { return ''; }
}

// Build v6 quote URL with safe flags (only apply route restrictions when onlyDexes present)
function buildQuoteUrl({ inputMint, outputMint, amount, slippageBps, onlyDexes }) {
  const qs = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(amount),
    slippageBps: String(slippageBps),
    swapMode: 'ExactIn',
    asLegacyTransaction: 'false',
  });
  if (onlyDexes) {
    qs.set('onlyDexes', onlyDexes);
    qs.set('onlyDirectRoutes', 'true');
    qs.set('restrictIntermediateTokens', 'true');
    qs.set('maxAccounts', String(Number(process.env.JUP_MAX_ACCOUNTS || 64)));
  }
  return `${BASE}/v6/quote?${qs.toString()}`;
}

function classifyBody(txt = '') {
  const t = String(txt).toLowerCase();
  if (t.includes('not tradable')) return 'NOT_TRADABLE';
  if (t.includes('no route') || t.includes('no_routes_found') || t.includes('could not find any route')) return 'NO_ROUTE';
  if (t.includes('too many requests') || t.includes('"statuscode":429')) return 'RATE_LIMIT';
  return 'OTHER';
}

/* ----------------------------- Jupiter -------------------------------- */

async function jupQuote({ inputMint, outputMint, amount, slippageBps = 1000, onlyDexes = '' }) {
  const url = buildQuoteUrl({ inputMint, outputMint, amount, slippageBps, onlyDexes });

  // Key the limiter to OUTPUT mint (that’s what we’re trying to buy)
  const res = await withJupQuotaForMint(outputMint, () =>
    jFetch(url, {
      headers: H,
      timeout: HTTP_TIMEOUT_MS,
      retries: Math.max(1, HTTP_RETRIES),
      on429: jup429Hook,
    })
  );

  const text = await res.text().catch(() => '');
  if (!res.ok) {
    if (res.status === 451 || NO_JUPITER) throw new Error('JUP_DISABLED');
    if (res.status === 429) {
      report429(Number(process.env.HTTP_COOLDOWN_JUP_MS || 300000));
      const err = new Error('RATE_LIMIT');
      err.status = 429;
      throw err;
    }
    const why = classifyBody(text);
    const e = new Error(why);
    e.status = res.status;
    e.details = text;
    throw e;
  }

  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { throw new Error('BAD_JSON'); }
  const r = firstRoute(json);
  if (!r) {
    const e = new Error('NO_ROUTE');
    e.status = 404;
    throw e;
  }
  return r;
}

/** Try direct; if “no route”, attempt 2-hop via SOL or USDC */
async function smartQuote(opts) {
  try {
    const r = await jupQuote(opts);
    return { route: r, via: 'direct' };
  } catch (e) {
    const msg = String(e?.message || e);
    if (msg === 'NOT_TRADABLE') throw e;
    if (msg === 'RATE_LIMIT') throw e;
    if (msg !== 'NO_ROUTE') throw e;

    const via =
      (opts.inputMint !== SOL && opts.outputMint !== SOL) ? SOL
    : (opts.inputMint !== USDC && opts.outputMint !== USDC) ? USDC
    : null;
    if (!via) throw e;

    // leg1: SOL->via (or via->token if input already via)
    const leg1 = await jupQuote({ ...opts, outputMint: via });
    const amt1 = Number(leg1?.outAmount ?? leg1?.routePlan?.[0]?.swapInfo?.outAmount ?? 0);
    if (!Number.isFinite(amt1) || amt1 <= 0) throw e;

    // leg2: via->token
    const leg2 = await jupQuote({ ...opts, inputMint: via, amount: Math.floor(amt1) });
    return { route: leg2, via: `2hop:${via}` };
  }
}

/* --------------------------------- Main -------------------------------- */

(async () => {
  if (NO_JUPITER) {
    console.log('JUP_DISABLED');
    process.exit(EXIT.OTHER);
  }

  const { mint, spendSol, dex, slip } = parseArgs();
  const amountLamports = toLamports(spendSol);

  // Canonicalize DEX restriction (meteora → "Meteora,Meteora DLMM", etc.)
  let onlyDexes = '';
  const rawDex = String(dex || 'any').toLowerCase();
  if (rawDex !== 'any' && rawDex !== 'all') {
    onlyDexes = canonOnlyDexes(rawDex); // uses shared mapper from jupClient
  }

  const opts = {
    inputMint: SOL,
    outputMint: mint,
    amount: amountLamports,
    slippageBps: (Number.isFinite(slip) && slip > 0) ? slip : 1000,
    onlyDexes,
  };

  try {
    const { route, via } = await smartQuote(opts);

    const out = Number(route?.outAmount ?? 0);
    const impact = Number(route?.priceImpactPct ?? 0);
    const label = labelsFromRoute(route) || (onlyDexes || 'Jupiter');

    console.log('✅ ROUTE FOUND');
    console.log(`via: ${via}`);
    console.log(`dex: ${label}`);
    console.log(`in:  ${spendSol.toFixed(6)} SOL (${amountLamports} lamports)`);
    console.log(`out: ${out} (atomic units of token)`);
    if (Number.isFinite(impact)) console.log(`priceImpactPct: ${impact}`);
    process.exit(EXIT.OK);
  } catch (e) {
    const msg = String(e?.message || e);
    if (msg === 'NOT_TRADABLE') { console.log('NOT_TRADABLE'); process.exit(EXIT.NOT_TRADABLE); }
    if (msg === 'RATE_LIMIT' || /429|too ?many ?requests/i.test(msg)) { console.log('RATE_LIMIT'); process.exit(EXIT.RATE_LIMIT); }
    if (msg === 'NO_ROUTE' || /could not find any route/i.test(msg)) { console.log('NO_ROUTE'); process.exit(EXIT.NO_ROUTE); }
    console.error('ERROR:', (e?.details || msg).slice(0, 400));
    process.exit(EXIT.OTHER);
  }
})();
