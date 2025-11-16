// File: bot/utils/smartQuote.mjs
// Thin, safe wrapper around Jupiter v6 quote that:
// - centralizes base URL + headers via jupBase.mjs
// - canonicalizes onlyDexes via venueRouter/jupClient fallback
// - applies stable route flags (direct, restrict, maxAccounts, ExactIn)
// - respects per-mint quota + 429 hooks from rateLimiters
// - exposes legacy aliases (quoteV6, smartQuote, jupQuoteV6)
// - re-exports jupClient utilities for backward compatibility

import dotenv from 'dotenv';
dotenv.config();

import { jFetch, applyJupHeaders } from './http.mjs';
import {
  withJupQuotaForMint,
  jup429Hook,
  report429Host,
  isJupCooling,
} from './rateLimiters.mjs';
import {
  buildQuoteUrl,
  makeJupHeaders,
  jupTier,
  JUP_BASE_URL,
} from './jupBase.mjs';

/* ------------------------------ dex mapping ------------------------------ */
let mapOnlyDexes = (v) => {
  const s = String(v || '').toLowerCase();
  if (!s) return '';
  if (s.includes('meteora')) return 'Meteora,Meteora DLMM';
  if (s.includes('raydium')) return 'Raydium';
  if (s.includes('orca')) return 'Orca';
  if (s.includes('pump')) return 'Pump';
  return v || '';
};
try {
  ({ mapOnlyDexes } = await import('./venueRouter.mjs'));
} catch {
  try { ({ mapOnlyDexes } = await import('./jupClient.mjs')); } catch {}
}

/* ------------------------------ route ready passthrough ------------------------------ */
let _isRouteReady = null;
try {
  const jc = await import('./jupClient.mjs');
  if (typeof jc.isRouteReady === 'function') _isRouteReady = jc.isRouteReady;
} catch {}

/* ------------------------------ internals ------------------------------ */
const isNoRouteMsg = (s = '') =>
  /NO_ROUTES_FOUND|COULD_NOT_FIND_ANY_ROUTE|no[_ ]route|not tradable|no_routes_found/i.test(String(s));

function applyStableFlags(qs, { direct = true, restrict = true, maxAccounts = 64 } = {}) {
  if (direct) qs.append('onlyDirectRoutes', 'true');
  if (restrict) qs.append('restrictIntermediateTokens', 'true');
  if (maxAccounts) qs.append('maxAccounts', String(maxAccounts));
  qs.append('asLegacyTransaction', 'false');
  qs.append('swapMode', 'ExactIn');
}

/* ------------------------------ quote core ------------------------------ */
export async function quoteV6(args = {}) {
  const inputMint = String(args.inputMint || args.inMint || '').trim();
  const outputMint = String(args.outputMint || args.outMint || '').trim();
  const amountRaw = String(args.amount ?? args.amountLamports ?? '0');
  const slippageBps = Number.isFinite(Number(args.slippageBps))
    ? Number(args.slippageBps)
    : Number(process.env.SLIPPAGE_BPS ?? 2000);

  if (!inputMint || !outputMint || Number(amountRaw) <= 0) return null;

  if (isJupCooling?.()) {
    // intentionally soft — quota gate will handle serialization
  }

  const qs = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(amountRaw),
    slippageBps: String(slippageBps),
  });
  applyStableFlags(qs, {
    direct: args.direct !== false,
    restrict: args.restrict !== false,
    maxAccounts: Number.isFinite(Number(args.maxAccounts))
      ? Number(args.maxAccounts)
      : 64,
  });

  const mappedOnlyDexes = (() => {
    const raw = args.onlyDexes || args.onlyDex || '';
    if (!raw) return '';
    return mapOnlyDexes(String(raw));
  })();
  if (mappedOnlyDexes) qs.append('onlyDexes', mappedOnlyDexes);

  const url = buildQuoteUrl(Object.fromEntries(qs));

  // Compose Pro-tier headers
  const headers = makeJupHeaders();
  applyJupHeaders(headers);

  const res = await withJupQuotaForMint(inputMint, () =>
    jFetch(url, {
      timeoutMs: Math.max(7000, Number(process.env.HTTP_TIMEOUT_MS ?? 7000)),
      retries: Math.max(1, Number(process.env.HTTP_RETRIES ?? 1)),
      headers,
      on429: jup429Hook,
      domain: 'JUPITER',
      tag: 'SMART_QUOTE',
    })
  );

  if (!res.ok) {
    try {
      if (res.status === 429) {
        const host = (() => { try { return new URL(JUP_BASE_URL).host; } catch { return 'api.jup.ag'; } })();
        report429Host?.(host);
      }
    } catch {}

    const body = (await res.text().catch(() => '')).slice(0, 300);
    if ([400, 404].includes(res.status) && isNoRouteMsg(body)) return null;
    if ([204, 451].includes(res.status)) return null;
    throw new Error(`smartQuote HTTP_${res.status}: ${body}`);
  }

  const json = await res.json().catch(() => null);
  if (!json) return null;

  if (Array.isArray(json?.data)) {
    const r = json.data.find(
      (x) => Number(x?.outAmount ?? 0) > 0 || (x?.routePlan && x.routePlan.length)
    );
    return r || null;
  }

  if (
    json &&
    (Number(json?.outAmount ?? 0) > 0 ||
      (Array.isArray(json?.routePlan) && json.routePlan.length > 0))
  ) {
    return json;
  }

  return null;
}

/* ------------------------------ exports ------------------------------ */
export default quoteV6;
export {
  quoteV6 as smartQuote,
  quoteV6 as jupQuoteV6,
  mapOnlyDexes,
};

export { default as _smartSwap } from './smartSwap.mjs';
export * from './smartSwap.mjs';

export const isRouteReady =
  _isRouteReady ||
  function minimalIsRouteReady(route) {
    try {
      if (!route) return false;
      if (Array.isArray(route?.routePlan) && route.routePlan.length > 0) return true;
      const out = Number(route?.outAmount ?? 0);
      return Number.isFinite(out) && out > 0;
    } catch {
      return false;
    }
  };
