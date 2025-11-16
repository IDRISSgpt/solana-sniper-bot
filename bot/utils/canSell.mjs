// File: bot/utils/canSell.mjs
// Purpose: Very fast "routeability" check before BUY/SELL.
// Strategy: check Dexscreener pools/liquidity/volume. If weak → park (forever by default).

import dotenv from 'dotenv';
dotenv.config({ override: true });

import { log } from './logger.mjs';
import { jFetch } from './http.mjs'; // your fetch wrapper with timeout/tags
import {
  isParked, markForever, markTemp, recordOk,
  bumpFail
} from './notTradableStore.mjs';

const PARK_DEAD_FOREVER = String(process.env.PARK_DEAD_FOREVER || 'true') === 'true';
const NOT_TRADABLE_TTL_MS = Number(process.env.NOT_TRADABLE_TTL_MS || 0);

const MIN_LIQ_USD = Number(process.env.CANSELL_MIN_LIQ_USD || 2000);
const MIN_VOL24_USD = Number(process.env.CANSELL_MIN_24H_VOL_USD || 5000);
const RECHECK_MS = Number(process.env.BUY_SKIP_TTL_MS || 3 * 60 * 60 * 1000);

const MAX_ATTEMPTS_TOTAL = Number(process.env.MAX_SELL_ATTEMPTS_TOTAL || 3);
const DS_TIMEOUT_MS = Number(process.env.DS_TIMEOUT_MS || 2500);

// Lightweight negative-result cache (per process) to avoid bursts
const NEG_CACHE_MS = Number(process.env.QUOTE_DEDUPE_MS || 60000);
const negCache = new Map(); // mint -> { until, reason }

function cacheNeg(mint, reason) {
  negCache.set(mint, { until: Date.now() + NEG_CACHE_MS, reason });
}
function negCached(mint) {
  const v = negCache.get(mint);
  if (!v) return null;
  if (v.until > Date.now()) return v;
  negCache.delete(mint);
  return null;
}

async function fetchDexscreener(mint) {
  const url = `https://api.dexscreener.com/latest/dex/tokens/${mint}`;
  try {
    const res = await jFetch(url, {
      timeoutMs: DS_TIMEOUT_MS,
      retry: 0,
      tag: 'DEXSCREENER',
      domain: 'DEXSCREENER',
    });
    return await res.json();
  } catch (e) {
    log?.(`[canSell] Dexscreener error for ${mint}: ${e?.message || e}`);
    return null;
  }
}

function summarizePairs(json) {
  const out = { ok: false, venues: [], liqUsd: 0, vol24Usd: 0 };
  if (!json?.pairs?.length) return out;
  let liq = 0, vol = 0;
  const venues = new Set();
  for (const p of json.pairs) {
    if (p?.liquidity?.usd) liq += Number(p.liquidity.usd || 0);
    if (p?.volume?.h24) vol += Number(p.volume.h24 || 0);
    if (p?.dexId) venues.add(String(p.dexId).toUpperCase());
  }
  out.liqUsd = liq;
  out.vol24Usd = vol;
  out.venues = [...venues];
  out.ok = (liq >= MIN_LIQ_USD) && (vol >= MIN_VOL24_USD);
  return out;
}

/**
 * Fast pre-check: Is this mint reasonably sellable on public DEXes?
 * Returns:
 *   { ok: true, venues: string[], reason?: string }
 *   { ok: false, reason: string }
 */
export async function canSellFast(mint) {
  if (isParked(mint)) return { ok: false, reason: 'parked' };
  const nc = negCached(mint);
  if (nc) return { ok: false, reason: `neg-cache:${nc.reason}` };

  const ds = await fetchDexscreener(mint);
  const sum = summarizePairs(ds);

  if (!sum.ok) {
    const reason = `low-liq/vol liq=$${sum.liqUsd.toFixed(0)} vol24=$${sum.vol24Usd.toFixed(0)}`;
    if (PARK_DEAD_FOREVER) {
      markForever(mint, reason);
      log?.(`[canSell] ❌ Parked forever: ${mint} → ${reason}`);
    } else {
      markTemp(mint, Math.max(1, RECHECK_MS), reason);
      log?.(`[canSell] ⏳ Parked TTL ${RECHECK_MS}ms: ${mint} → ${reason}`);
    }
    cacheNeg(mint, reason);
    return { ok: false, reason };
  }

  recordOk(mint);
  return { ok: true, venues: sum.venues };
}

/**
 * Call on each failed SELL attempt so we can auto-park after budget is exhausted.
 * If total failures >= MAX_ATTEMPTS_TOTAL → park forever (or TTL per env).
 */
export function recordSellFailure(mint, venue, finalReason = 'attempts-exhausted') {
  const counts = bumpFail(mint, venue || 'UNKNOWN');
  if ((counts._total || 0) >= MAX_ATTEMPTS_TOTAL) {
    if (PARK_DEAD_FOREVER || !NOT_TRADABLE_TTL_MS) {
      markForever(mint, finalReason);
      return { parked: true, forever: true };
    } else {
      markTemp(mint, NOT_TRADABLE_TTL_MS, finalReason);
      return { parked: true, forever: false, ttlMs: NOT_TRADABLE_TTL_MS };
    }
  }
  return { parked: false };
}
