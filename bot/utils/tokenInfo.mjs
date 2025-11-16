// File: bot/utils/tokenInfo.mjs
//
// Lightweight token metadata fetcher with optional Jupiter meta,
// Dexscreener hints, and a tiny in-memory cache to reduce HTTP load.
//
// Honors env flags:
//   DISABLE_JUP_META=true     → never hit tokens.jup.ag
//   NO_JUPITER=true           → short-circuit all Jupiter calls (global kill switch)
//   DS_TIMEOUT_MS=7000        → dexscreener timeout
//
// Exports:
//   getTokenInfo(mint: string) -> { mint, symbol, name, decimals, lpUsd?, logoURI? }
//   clearTokenInfoCache(mint?)
//
// Patch updates:
// - Correct jFetchJson shape usage ({ ok, status, json }).
// - Explicit timeouts passed to jFetchJson (http.mjs honors timeout/timeoutMs).
// - Extract decimals/logoURI from DS/Jupiter when available; sane fallbacks.
// - clearTokenInfoCache() clears all when called without args.
// - Respect unified header system (buildJupHeaders) — **NO direct JUP_API_KEY**
// - Use withJupQuotaForMint + jup429Hook for Jupiter meta; host-aware 429 backoff.
// - Support JUP_TOKENS_BASE_URL override via jupBase.jupTokensUrl().
// - Treat 204/451 as JUP disabled and NO_JUPITER=true as hard short-circuit.

import '../utils/env.mjs';
import { buildJupHeaders } from '../utils/env.mjs';

import { jFetchJson } from './http.mjs'; // -> { ok, status, json, res, text, url }
import { withJupQuotaForMint, jup429Hook, report429Host } from './rateLimiters.mjs';
import { jupTokensUrl } from './jupBase.mjs';

const _BASE_DS        = (process.env.DS_URL_TOKEN  || 'https://api.dexscreener.com/latest/dex/tokens').replace(/\/+$/,'');
const _BASE_DS_PAIRS  = (process.env.DS_URL_PAIRS  || 'https://api.dexscreener.com/latest/dex/pairs').replace(/\/+$/,'');

const DS_TIMEOUT_MS   = Number(process.env.DS_TIMEOUT_MS ?? 7000);
const DISABLE_JUP_META = String(process.env.DISABLE_JUP_META ?? 'false') === 'true';
const NO_JUPITER       = String(process.env.NO_JUPITER ?? 'false').toLowerCase() === 'true';

// Removed local JUP_API_KEY (ALL Jupiter keys now come from buildJupHeaders)

const _cache = new Map(); // mint -> Promise<Info>

/* --------------------------------- utils --------------------------------- */

const sleep = (ms = 0) => new Promise(res => setTimeout(res, ms));
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const safeNum = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

function sanitizeSym(s) {
  s = String(s || '').normalize('NFKC').trim();
  if (!s) return '';
  // visible ASCII only; collapse whitespace; clamp length
  s = s.replace(/[^\x20-\x7E]+/g, '').replace(/\s+/g, ' ');
  if (s.length > 24) s = s.slice(0, 24);
  return s;
}

/* ----------------------------- DexScreener ------------------------------- */

function pickBestFromDexscreener(pairs, mint) {
  const WSOL = 'So11111111111111111111111111111111111111112';
  const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

  let best = null;
  for (const p of pairs) {
    const base = p?.baseToken?.address;
    const quote = p?.quoteToken?.address;
    if (base !== mint && quote !== mint) continue;

    const tk = base === mint ? p?.baseToken : p?.quoteToken;
    const sym = sanitizeSym(tk?.symbol || p?.baseToken?.symbol || p?.quoteToken?.symbol || '');
    const name = sanitizeSym(tk?.name || p?.baseToken?.name || p?.quoteToken?.name || '');
    const decimals = clamp(safeNum(tk?.decimals ?? 9, 9), 0, 12);
    const lpUsd = safeNum(p?.liquidity?.usd, null);
    const logoURI = String(p?.info?.imageUrl || '').trim();

    let score = 0;
    if (base === WSOL || quote === WSOL) score += 2;
    if (base === USDC || quote === USDC) score += 2;
    if (lpUsd) score += Math.min(4, Math.log10(1 + lpUsd));
    if (logoURI) score += 0.5;

    if (!best || score > best._score) {
      best = { mint, symbol: sym, name, decimals, lpUsd, logoURI, _score: score };
    }
  }
  if (best) delete best._score;
  return best;
}

async function fetchFromDexscreener(mint) {
  const urls = [
    `${_BASE_DS}/${encodeURIComponent(mint)}`,
    `${_BASE_DS_PAIRS}/solana/${encodeURIComponent(mint)}`,
  ];
  for (const url of urls) {
    try {
      const { ok, status, json } = await jFetchJson(url, {
        timeout: DS_TIMEOUT_MS,
        headers: {
          accept: 'application/json',
          Origin: 'https://dexscreener.com',
          'User-Agent': 'Mozilla/5.0',
        },
        domain: 'DEX',
        tag: 'DEX',
        retries: 1,
      });
      if (!ok || !json) continue;

      const pairs = Array.isArray(json.pairs) ? json.pairs : [];
      if (!pairs.length) continue;

      const pick = pickBestFromDexscreener(pairs, mint);
      if (pick) return pick;
    } catch {
      // ignore and try next
    }
  }
  return null;
}

/* -------------------------------- Jupiter -------------------------------- */

async function fetchFromJupiter(mint) {
  if (DISABLE_JUP_META || NO_JUPITER) return null;
  
  // Skip known base tokens
  const WSOL = 'So11111111111111111111111111111111111111112';
  const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  if (mint === WSOL) {
    return { mint, symbol: 'SOL', name: 'Wrapped SOL', decimals: 9, logoURI: null };
  }
  if (mint === USDC) {
    return { mint, symbol: 'USDC', name: 'USD Coin', decimals: 6, logoURI: null };
  }

  // Build URL via jupBase resolver
  const url = jupTokensUrl(`/token/${encodeURIComponent(mint)}`);

  // Unified Jupiter headers
  const headers = {
    ...buildJupHeaders(),
    accept: 'application/json',
    Origin: 'https://jup.ag',
    'User-Agent': 'Mozilla/5.0',
  };

  try {
    const { ok, status, json } = await withJupQuotaForMint(mint, () =>
      jFetchJson(url, {
        timeout: 6000,
        headers,
        on429: jup429Hook,
        domain: 'JUPITER',
        tag: 'JUP_META',
      })
    );

    if (status === 204 || status === 451) return null;

    if (!ok || !json || typeof json !== 'object') {
      if (status === 429) report429Host('tokens.jup.ag', 15000);
      return null;
    }

    const symbol   = sanitizeSym(json.symbol || '');
    const name     = sanitizeSym(json.name || '');
    const decimals = clamp(safeNum(json.decimals ?? 9, 9), 0, 12);
    const logoURI  = String(json.logoURI || json.logo || '').trim();

    return { mint, symbol, name, decimals, logoURI };
  } catch {
    return null;
  }
}

/* -------------------------------- Fallback -------------------------------- */

function minimalInfo(mint) {
  return { mint, symbol: '???', name: 'Unknown', decimals: 9, logoURI: null, lpUsd: null };
}

async function _resolveTokenInfo(mint) {
  const ds = await fetchFromDexscreener(mint);
  if (ds) return ds;

  const jm = await fetchFromJupiter(mint);
  if (jm) return jm;

  return minimalInfo(mint);
}

/* --------------------------------- API ----------------------------------- */

export async function getTokenInfo(mint) {
  mint = String(mint || '').trim();
  if (!mint) return minimalInfo('');

  let p = _cache.get(mint);
  if (!p) {
    p = (async () => {
      for (let i = 0; i < 2; i++) {
        const info = await _resolveTokenInfo(mint);
        if (info && typeof info === 'object') {
          return {
            mint,
            symbol: sanitizeSym(info.symbol || '???'),
            name: sanitizeSym(info.name || 'Unknown'),
            decimals: clamp(safeNum(info.decimals ?? 9, 9), 0, 12),
            logoURI: info.logoURI || null,
            lpUsd: safeNum(info.lpUsd ?? null, null)
          };
        }
        await sleep(150);
      }
      return minimalInfo(mint);
    })();
    _cache.set(mint, p);
  }

  try {
    return await p;
  } catch {
    _cache.delete(mint);
    return minimalInfo(mint);
  }
}

export function clearTokenInfoCache(mint) {
  if (mint) _cache.delete(String(mint).trim());
  else _cache.clear();
}
