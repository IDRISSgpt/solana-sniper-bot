// File: bot/utils/venueRouter.mjs
// Central DEX routing + Jupiter v6 helpers.
// 2025-11 patch: adds Ultra-fallback retry when Pro lane fails (restricted/empty/no-route).
// Keeps full structure, caching, and delta logging intact.

import dotenv from 'dotenv';
dotenv.config();

import { quoteV6, sendSwapV6, mapOnlyDexes } from './jupClient.mjs';
import { log, info, warn } from './logger.mjs';
import {
  withJupQuotaForMint,
  jup429Hook,
  report429,
  isJupCooling,
} from './rateLimiters.mjs';

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */
export const MINTS = {
  WSOL: 'So11111111111111111111111111111111111111112',
  USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
};

/* -------------------------------------------------------------------------- */
/* Env & defaults                                                             */
/* -------------------------------------------------------------------------- */
const JUP_SHARED_ACCOUNTS = String(process.env.JUP_SHARED_ACCOUNTS ?? 'false') === 'true';
const BROADCAST_FANOUT = Math.max(
  1,
  Number(process.env.RPC_BROADCAST_FANOUT ?? process.env.BROADCAST_FANOUT ?? 2),
);
const ENV_BUY_SLIPPAGE_BPS = Number(process.env.SLIPPAGE_BPS) || 100;
const ENV_SELL_SLIPPAGE_BPS = Number(process.env.SELL_SLIPPAGE_BPS) || ENV_BUY_SLIPPAGE_BPS;
const JUP_CU_PRICE_ULO = Number(process.env.JUP_CU_PRICE_ULO) || undefined;
const JUP_PRIORITIZATION_FEE_LAMPORTS =
  Number(process.env.JUP_PRIORITIZATION_FEE_LAMPORTS) || undefined;
const JUP_MAX_ACCOUNTS = Number(process.env.JUP_MAX_ACCOUNTS) || 64;
const ENV_JUP_ONLY_DEXES = (process.env.JUP_ONLY_DEXES || '').trim();
const ENV_SELL_ONLY_DEXES = (process.env.SELL_ONLY_DEXES || '').trim();
const ALLOW_2HOP_GLOBAL =
  String(process.env.JUP_ALLOW_2HOP ?? process.env.SELL_ALLOW_2HOP ?? 'true') === 'true';
const NO_JUPITER = String(process.env.NO_JUPITER ?? 'false').toLowerCase() === 'true';

// 🧩 Ultra Hybrid Settings
const ULTRA_ENABLED = String(process.env.ULTRA_ENABLED ?? 'false') === 'true';
const ULTRA_API_KEY = process.env.ULTRA_API_KEY || null;
const ULTRA_BASE_URL = process.env.ULTRA_BASE_URL || 'https://api.jup.ag';
const ULTRA_QUOTE_PATH = process.env.ULTRA_QUOTE_PATH || '/swap/v1/quote';
const ULTRA_SWAP_PATH = process.env.ULTRA_SWAP_PATH || '/swap/v1/swap';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */
function assertJupiterEnabled() {
  if (NO_JUPITER) {
    const err = new Error('jupiter_disabled');
    err.status = 451;
    throw err;
  }
}
function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : undefined;
}
function pickSlippageBps(overrideBps, kind) {
  const ov = n(overrideBps);
  if (Number.isFinite(ov)) return ov;
  return kind === 'sell' ? ENV_SELL_SLIPPAGE_BPS : ENV_BUY_SLIPPAGE_BPS;
}
function buildQuoteArgs(base, { onlyDexesCsv, directOnly = true } = {}) {
  const out = { ...base };
  out.onlyDirectRoutes = directOnly;
  out.restrictIntermediateTokens = directOnly;
  out.maxAccounts = JUP_MAX_ACCOUNTS;
  if (onlyDexesCsv) out.onlyDexes = onlyDexesCsv;
  return out;
}
export function buildSendOpts(extra = {}) {
  const base = {
    wrapAndUnwrapSol: true,
    dynamicComputeUnitLimit: true,
    fanout: BROADCAST_FANOUT,
    useSharedAccounts: JUP_SHARED_ACCOUNTS,
  };
  if (JUP_CU_PRICE_ULO) base.cuPriceUlo = JUP_CU_PRICE_ULO;
  if (JUP_PRIORITIZATION_FEE_LAMPORTS)
    base.prioritizationFeeLamports = JUP_PRIORITIZATION_FEE_LAMPORTS;
  return { ...base, ...extra };
}
export const ONLY_DEX_CANONICAL = {
  meteora: 'Meteora,Meteora DLMM',
  raydium: 'Raydium',
  orca: 'Orca',
  phoenix: 'Phoenix',
  openbook: 'OpenBook',
  pump: 'Pump',
};

function labelsFromRoute(quote) {
  try {
    return (
      (quote?.routePlan || [])
        .map((p) => p?.swapInfo?.label)
        .filter(Boolean)
        .join(' -> ') || '(n/a)'
    );
  } catch {
    return '(n/a)';
  }
}

/* -------------------------------------------------------------------------- */
/* Retry wrapper + cache (P1–P2)                                              */
/* -------------------------------------------------------------------------- */
const quoteCache = new Map(); // key: JSON.stringify(args)

async function retryIf429(fn, retries = 3, baseDelay = 300) {
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (e) {
      const msg = String(e?.message || e);
      if (/429|RATE_LIMIT/i.test(msg)) {
        const delay = baseDelay * Math.pow(2, i);
        warn(`429 from Jupiter, retrying in ${delay}ms`);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      throw e;
    }
  }
  throw new Error('Max retries exceeded');
}

/* -------------------------------------------------------------------------- */
/* Ultra fallback helper                                                      */
/* -------------------------------------------------------------------------- */
async function quoteUltra(args, { slippageBps, onlyDexesCsv }) {
  if (!ULTRA_ENABLED || !ULTRA_API_KEY) {
    warn(`[venueRouter][ULTRA] Ultra lane disabled or missing key`);
    return null;
  }
  try {
    const params = new URLSearchParams({
      ...args,
      slippageBps: String(slippageBps ?? ENV_BUY_SLIPPAGE_BPS),
      onlyDirectRoutes: 'false',
      restrictIntermediateTokens: 'false',
      maxAccounts: String(JUP_MAX_ACCOUNTS),
    });
    const url = `${ULTRA_BASE_URL}${ULTRA_QUOTE_PATH}?${params.toString()}`;
    const res = await fetch(url, {
      headers: { 'x-api-key': ULTRA_API_KEY },
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`ULTRA_HTTP_${res.status} ${txt.slice(0, 200)}`);
    }
    const j = await res.json();
    log(`[venueRouter][ULTRA-QUOTE] ✅ fetched Ultra quote (${args.inputMint}→${args.outputMint})`, 'QUOTE');
    return j;
  } catch (e) {
    warn(`[venueRouter][ULTRA-QUOTE] ❌ failed Ultra quote: ${e.message}`);
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Quote + send helpers                                                       */
/* -------------------------------------------------------------------------- */
async function quoteV6DirectFirstThenHop(args, { mintKeyForQuota, onlyDexesCsv, slippageBps, kind }) {
  // 🧠 Defensive: prevent self-quote (inputMint === outputMint)
  if (args?.inputMint && args?.outputMint && args.inputMint === args.outputMint) {
    warn(`[venueRouter][DEFENSIVE] inputMint === outputMint (${args.inputMint}); skipping Jupiter quote`, 'QUOTE');
    return { __restrictedFallback: true };
  }

  const cacheKey = JSON.stringify({ args, onlyDexesCsv, kind });
  if (quoteCache.has(cacheKey)) return quoteCache.get(cacheKey);

  async function q(directOnly) {
    const qa = buildQuoteArgs(
      { ...args, ...(Number.isFinite(slippageBps) ? { slippageBps } : {}) },
      { onlyDexesCsv, directOnly },
    );
    if (isJupCooling()) await new Promise((r) => setTimeout(r, 200));
    return withJupQuotaForMint(mintKeyForQuota, () =>
      retryIf429(() => quoteV6(qa, { on429: jup429Hook })),
    );
  }

  try {
    const q1 = await q(true);

    // 🔥 detect restricted-fallback or empty quote and short-circuit retries
    if (!q1 || (typeof q1 === 'object' && q1.__restrictedFallback)) {
      log(`[quoteV6DirectFirstThenHop] ⚡ restricted-fallback quote used — skipping further retries`, 'QUOTE');
      quoteCache.set(cacheKey, q1 || { __restrictedFallback: true });
      return q1;
    }

    quoteCache.set(cacheKey, q1);
    return q1;
  } catch (e) {
    const msg = String(e?.message || e);

    // 🔥 restricted / empty / parse / no-route errors trigger Ultra fallback
    if (/restricted|parse|empty|no route/i.test(msg)) {
      warn(`[venueRouter] ⚡ restricted/empty quote detected → trying Ultra fallback`, 'QUOTE');
      if (ULTRA_ENABLED) {
        const ultraQuote = await quoteUltra(args, { slippageBps, onlyDexesCsv });
        if (ultraQuote) {
          quoteCache.set(cacheKey, ultraQuote);
          return ultraQuote;
        }
      }
      warn(`[venueRouter] ⚠️ Ultra fallback unavailable or failed; trying unrestricted Jupiter`, 'QUOTE');
      try {
        const q2 = await q(false);
        quoteCache.set(cacheKey, q2 || { __restrictedFallback: true });
        return q2;
      } catch (fallbackErr) {
        warn(`[venueRouter] ❌ fallback quote failed: ${fallbackErr.message}`, 'QUOTE');
        throw fallbackErr;
      }
    }

    if (ALLOW_2HOP_GLOBAL) {
      try {
        const q2 = await q(false);
        quoteCache.set(cacheKey, q2);
        return q2;
      } catch (e2) {
        if (/429/.test(String(e2))) report429(15000);
        throw e2;
      }
    }

    if (/429/.test(msg)) report429(15000);
    throw e;
  }
}

/* -------------------------------------------------------------------------- */
/* Exitability check (P3)                                                     */
/* -------------------------------------------------------------------------- */
export async function exitabilityCheck(mint) {
  try {
    const quote = await quoteV6DirectFirstThenHop(
      { inputMint: mint, outputMint: MINTS.WSOL, amountLamports: '1000000' },
      { mintKeyForQuota: mint, slippageBps: ENV_SELL_SLIPPAGE_BPS, kind: 'sell' },
    );
    const out = Number(quote?.outAmount ?? 0);
    return { ok: out > 0, estOut: out / 1e9 };
  } catch (e) {
    return { ok: false, estOut: null, reason: e?.message || String(e) };
  }
}

/* -------------------------------------------------------------------------- */
/* Buy / Sell via Jupiter v6 (P4 delta logs)                                  */
/* -------------------------------------------------------------------------- */
export async function buyViaJupiter(opts = {}) {
  assertJupiterEnabled();
  const inputMint = String(opts.inputMint ?? MINTS.WSOL);
  const outputMint = String(opts.outputMint ?? MINTS.USDC);
  const amountLamports = String(opts.amountLamports);
  const slippageBps = pickSlippageBps(opts.slippageBps, 'buy');
  const onlyDexesCsv = opts.onlyDexesCsv ? String(opts.onlyDexesCsv) : undefined;

  const quote = await quoteV6DirectFirstThenHop(
    { inputMint, outputMint, amountLamports },
    { mintKeyForQuota: outputMint, onlyDexesCsv, slippageBps, kind: 'buy' },
  );

  const labels = labelsFromRoute(quote);
  info(`[venueRouter] BUY route ${labels}`);

  const txid = await withJupQuotaForMint(outputMint, () =>
    sendSwapV6(quote, buildSendOpts({ slippageBps })),
  );

  const outAmt = Number(quote?.outAmount ?? 0) / 1e9;
  const inAmt = Number(quote?.inAmount ?? 0) / 1e9;
  const delta = outAmt && inAmt ? ((outAmt - inAmt) / inAmt) * 100 : 0;
  info(`[venueRouter] BUY executed ${inAmt.toFixed(4)}→${outAmt.toFixed(4)} SOL (${delta.toFixed(2)}%)`);

  return { txid, labels, via: 'jupiterV6' };
}

export async function sellViaJupiter(opts = {}) {
  assertJupiterEnabled();
  const inputMint = String(opts.inputMint);
  const outputMint = String(opts.outputMint ?? MINTS.WSOL);
  const amountLamports = String(opts.amountLamports);
  const slippageBps = pickSlippageBps(opts.slippageBps, 'sell');
  const onlyDexesCsv = opts.onlyDexesCsv ? String(opts.onlyDexesCsv) : undefined;

  const quote = await quoteV6DirectFirstThenHop(
    { inputMint, outputMint, amountLamports },
    { mintKeyForQuota: inputMint, onlyDexesCsv, slippageBps, kind: 'sell' },
  );

  const labels = labelsFromRoute(quote);
  info(`[venueRouter] SELL route ${labels}`);

  const txid = await withJupQuotaForMint(inputMint, () =>
    sendSwapV6(quote, buildSendOpts({ slippageBps })),
  );

  const outAmt = Number(quote?.outAmount ?? 0) / 1e9;
  const inAmt = Number(quote?.inAmount ?? 0) / 1e9;
  const delta = outAmt && inAmt ? ((outAmt - inAmt) / inAmt) * 100 : 0;
  info(`[venueRouter] SELL executed ${inAmt.toFixed(4)}→${outAmt.toFixed(4)} SOL (${delta.toFixed(2)}%)`);

  return { txid, labels, via: 'jupiterV6' };
}

/* -------------------------------------------------------------------------- */
/* Export                                                                     */
/* -------------------------------------------------------------------------- */
export default {
  buildSendOpts,
  mapOnlyDexes,
  buyViaJupiter,
  sellViaJupiter,
  exitabilityCheck,
};
