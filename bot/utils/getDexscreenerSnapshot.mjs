// File: bot/utils/getDexscreenerSnapshot.mjs
// Purpose: Reliable LP detection (DexScreener → fallback → SOL normalization)
// - Uses /search endpoint (no token endpoint failures)
// - Picks largest pool
// - Normalizes LP to SOL for consistent buy sizing
// - Graceful fallback: return { lpBest: 0 } but never break

import fetch from "./fetch-debug.mjs";

const WSOL = "So11111111111111111111111111111111111111112";
const SOL_SYMBOLS = new Set(["SOL", "wSOL", "WSOL"]);

export default async function getDexscreenerSnapshot(mint) {
  if (!mint) return { lpBest: 0, pairs: [], symbol: null, name: null, solLp: 0 };

  // Use search endpoint (more reliable)
  const url = `https://api.dexscreener.com/latest/dex/search?q=${mint}`;

  let json;
  try {
    const r = await fetch(url, { timeout: 3000 }).catch(() => null);
    if (!r || !r.ok) return { lpBest: 0, pairs: [], symbol: null, name: null, solLp: 0 };
    json = await r.json();
  } catch {
    return { lpBest: 0, pairs: [], symbol: null, name: null, solLp: 0 };
  }

  const pairs = Array.isArray(json?.pairs) ? json.pairs : [];
  if (!pairs.length) return { lpBest: 0, pairs: [], symbol: null, name: null, solLp: 0 };

  let best = null;

  // Choose the pool with the highest SOL-side liquidity
  for (const p of pairs) {
    const baseSym = p?.baseToken?.symbol || "";
    const quoteSym = p?.quoteToken?.symbol || "";

    // We want the pool that pairs against SOL
    const isSolPair = SOL_SYMBOLS.has(baseSym) || SOL_SYMBOLS.has(quoteSym);
    if (!isSolPair) continue;

    const usd = Number(p?.liquidity?.usd || 0);
    if (!best || usd > Number(best?.liquidity?.usd || 0)) {
      best = p;
    }
  }

  // If no SOL pool found, fallback to largest pool available
  if (!best) {
    best = pairs.sort((a, b) => (Number(b?.liquidity?.usd || 0) - Number(a?.liquidity?.usd || 0)))[0];
  }

  if (!best) return { lpBest: 0, pairs, symbol: null, name: null, solLp: 0 };

  const lpUsd = Number(best?.liquidity?.usd || 0);

  // Convert LP USD → LP SOL using current SOL price if provided
  const solPrice = Number(best?.priceUsd) > 0 ? Number(best.priceUsd) : 150; // fallback guess
  const lpSol = lpUsd / solPrice;

  return {
    lpBest: lpSol, // Use SOL as the decision metric
    solLp: lpSol,
    pairs,
    symbol: best?.baseToken?.symbol || null,
    name: best?.baseToken?.name || null,
  };
}
