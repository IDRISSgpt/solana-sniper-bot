// Jupiter REST quote fallback for autosell/autobuy — Pro-tier unified build
// 2025-10: aligned with jupBase (buildQuoteUrl/makeJupHeaders), no hard-coded /v6 paths
// Uses Pro-tier x-api-key header via makeJupHeaders(), full retry/backoff + 429 cooling

import 'dotenv/config';
import { jFetch } from './http.mjs';
import {
  withJupQuotaForMint,
  jup429Hook,
  isJupCooling,
  report429,
} from './rateLimiters.mjs';
import {
  buildQuoteUrl,
  makeJupHeaders,
  applyJupHeaders,
  jupTier,
} from './jupBase.mjs';

export const WSOL = 'So11111111111111111111111111111111111111112';

/* ------------------ Env & constants ------------------ */
const JUP_TIMEOUT_MS = Number(process.env.JUP_TIMEOUT_MS ?? 8000);
const JUP_RETRIES = Number(process.env.JUP_RETRIES ?? 1);
const JUP_SLIPPAGE_BPS_DEFAULT = Number(process.env.JUP_SLIPPAGE_BPS ?? 100);

const ONLY_DEXES_RAW = String(process.env.SELL_ONLY_DEXES ?? process.env.JUP_ONLY_DEXES ?? '').trim();
const SELL_ALLOW_2HOP = String(process.env.SELL_ALLOW_2HOP ?? 'true') === 'true';
const RESTRICT_TOKENS_ENV =
  String(process.env.HOLDINGS_RESTRICT_TOKENS ?? process.env.JUP_RESTRICT_TOKENS ?? 'false') === 'true';
const NO_JUPITER = String(process.env.NO_JUPITER ?? 'false').toLowerCase() === 'true';

/* ------------------ DEX canonicalization ------------------ */
const CANON = {
  meteora: ['Meteora', 'Meteora DLMM'],
  raydium: ['Raydium'],
  orca: ['Orca'],
  pump: ['Pump'],
};
function canonicalOnlyDexes(csv) {
  if (!csv) return '';
  const uniq = new Set();
  for (const part of csv.split(/[,\s]+/).map(s => s.trim()).filter(Boolean)) {
    const lower = part.toLowerCase();
    const mapped = CANON[lower] || [part];
    for (const n of mapped) uniq.add(n);
  }
  return Array.from(uniq).join(',');
}
function isPumpOnly(csv) {
  if (!csv) return false;
  const parts = csv.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return parts.length > 0 && parts.every(p => p === 'pump');
}

/**
 * ✅ Do NOT default to Meteora-only when unset
 * If user didn't specify DEX constraints, allow full routing.
 * ONLY_DEXES will be an empty string unless explicitly set in env.
 */
const ONLY_DEXES = ONLY_DEXES_RAW ? canonicalOnlyDexes(ONLY_DEXES_RAW) : '';

/* ------------------ helpers ------------------ */
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const _cache = new Map();
const JUP_CACHE_MAX = Math.max(50, Number(process.env.JUP_CACHE_MAX ?? 500));
function _setCache(key, val) {
  _cache.set(key, val);
  while (_cache.size > JUP_CACHE_MAX) {
    const k = _cache.keys().next().value;
    _cache.delete(k);
  }
}

/* ------------------ internal fetch ------------------ */
async function _fetchQuote(url, mint) {
  if (isJupCooling()) throw new Error('JUP_COOLING');
  let headers = makeJupHeaders();
  try { if (applyJupHeaders) applyJupHeaders(headers); } catch {}
  return withJupQuotaForMint(mint, () =>
    jFetch(url, {
      headers,
      timeoutMs: JUP_TIMEOUT_MS,
      retries: JUP_RETRIES,
      on429: jup429Hook,
      domain: 'JUPITER',
      tag: 'JUP_QUOTE',
    })
  );
}

/* ------------------ main logic ------------------ */
export async function getBestRoute({
  inputMint,
  outputMint = WSOL,
  amount,
  onlyDexes = ONLY_DEXES,
  allow2hop = SELL_ALLOW_2HOP,
  restrictIntermediateTokens = RESTRICT_TOKENS_ENV,
  slippageBps = JUP_SLIPPAGE_BPS_DEFAULT,
}) {
  if (!amount || Number(amount) <= 0) return null;
  if (NO_JUPITER || isJupCooling()) return null;

  const tier = jupTier();

  /**
   * ✅ If no explicit DEX restriction → allow full JUP routing
   * ✅ Do NOT implicitly restrict to Meteora/DLMM
   */
  const onlyDexesEff = onlyDexes && !isPumpOnly(onlyDexes) ? onlyDexes : '';

  const attempts = [
    { restrict: restrictIntermediateTokens, direct: !allow2hop, label: 'env' },
    { restrict: true, direct: !allow2hop, label: 'force_restrict' },
    { restrict: true, direct: true, label: 'force_direct' },
  ];

  for (const a of attempts) {
    const key = `${inputMint}:${outputMint}:${amount}:${onlyDexesEff}:${a.direct?1:0}:${a.restrict?1:0}:${slippageBps}`;
    if (_cache.has(key)) return _cache.get(key);

    const url = buildQuoteUrl({
      inputMint,
      outputMint,
      amount: String(amount),
      slippageBps: String(slippageBps),
      swapMode: 'ExactIn',
      onlyDirectRoutes: a.direct,
      restrictIntermediateTokens: a.restrict,
      onlyDexes: onlyDexesEff,
      maxAccounts: Number(process.env.JUP_MAX_ACCOUNTS ?? 64),
    });

    await sleep(40 + Math.floor(Math.random() * 40));
    try {
      const res = await _fetchQuote(url, inputMint);
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        if (res.status === 451 || res.status === 204) return null;
        if (res.status === 429) { report429(15000); continue; }
        if (/restrict_intermediate_tokens.*not supported|requires_intermediate_tokens_support/i.test(body)) continue;
        continue;
      }

      const data = await res.json().catch(() => null);
      if (!data) continue;
      const route = Array.isArray(data?.data) ? data.data[0] : data;
      const outLamports = Number(route?.outAmount || 0);
      if (!outLamports || outLamports <= 0) continue;

      const result = { route, outAmountLamports: outLamports };
      _setCache(key, result);
      return result;
    } catch (err) {
      const msg = String(err?.message || err);
      if (/429|rate limit/i.test(msg)) report429(15000);
      continue;
    }
  }
  return null;
}

/* ------------------ convenience wrappers ------------------ */
export async function getSellQuoteLamports(opts) {
  const best = await getBestRoute(opts);
  return best?.outAmountLamports || 0;
}

export async function getSellQuoteSol(opts) {
  const lamports = await getSellQuoteLamports(opts);
  return lamports ? lamports / 1e9 : 0;
}

export default {
  getBestRoute,
  getSellQuoteLamports,
  getSellQuoteSol,
  WSOL,
};
