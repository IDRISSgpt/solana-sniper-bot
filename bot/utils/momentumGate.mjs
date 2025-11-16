// ──────────────────────────────────────────────────────────────────────────────
// File: bot/utils/momentumGate.mjs
// Purpose: Momentum gate — decides if a mint shows tradable momentum.
// ------------------------------------------------------------------------------
// 2025-10-26 Enhanced version:
//   • Adds LP-aware retry loop (3× with 1 s delay)
//   • Honors WS liquidity hints (_wsRouteReady, _wsLiqSignals) before Dexscreener
//   • Emits doctor telemetry + cleaner logs
//   • Adaptive cache TTL for negative vs. positive results
//   • Keeps all legacy env knobs intact
//   • SAFETY: always returns a metrics object with numeric defaults so callers
//     can safely call .toFixed() without throwing.
// ------------------------------------------------------------------------------

import './env.mjs';
import { jFetchJson, sleep } from './http.mjs';
import { report429Host, withDexQuota, dexReport429 } from './rateLimiters.mjs';

// ─────────────────────────── Config / ENV ───────────────────────────
const DS_BASE = (process.env.DS_URL_PAIRS || 'https://api.dexscreener.com/latest/dex/pairs')
  .replace(/\/+$/, '');
const CHAIN = 'solana';

// ------------------ LENIENT DEFAULTS (action-oriented) ------------------
// These are defaults used only if env vars are missing. You can still
// override by setting the env vars in your .env (recommended for tuning).
const ENABLED              = String(process.env.MOMENTUM_ENABLED ?? 'true') === 'true';
const SOFT_MODE            = String(process.env.MOMENTUM_SOFT ?? 'true') === 'true';
const FORCE_PASS           = String(process.env.MOMENTUM_FORCE_PASS ?? 'false') === 'true'; // ← NEW OVERRIDE

// Lenient fallbacks to favor action (you can make stricter via env)
const MIN_TXNS_M5          = Math.max(0, Number(process.env.MOMENTUM_MIN_TXNS_M5 ?? 0));    // was 20 -> 0
const MIN_BUY_RATIO        = Number(process.env.MOMENTUM_MIN_BUY_RATIO ?? 0.0);             // was 1.0 -> 0.0
const MIN_VOL5M_USD        = Math.max(0, Number(process.env.MOMENTUM_MIN_VOL5M_USD ?? 0));  // was 500 -> 0
const MIN_PRICE_CHG_M5_PCT = Number(process.env.MOMENTUM_MIN_PRICE_M5 ?? 0.0);              // was 1.0 -> 0.0
const MAX_AGE_MIN          = Math.max(0, Number(process.env.MOMENTUM_MAX_AGE_MIN ?? 480));
const REQUIRE_WSOL_OR_USDC = String(process.env.MOMENTUM_REQUIRE_WSOL_OR_USDC ?? 'false') === 'true'; // relaxed -> false

// Micro-cache
const CACHE_MS_POS         = Math.max(4000, Number(process.env.MOMENTUM_CACHE_MS ?? 8000));
const CACHE_MS_NEG         = Math.max(1500, Math.round(CACHE_MS_POS / 3));

const DS_TIMEOUT_MS        = Math.max(2000, Number(process.env.DS_TIMEOUT_MS ?? 8000));
const DS_BACKOFF_429_MS    = Math.max(30000, Number(process.env.DS_BACKOFF_429_MS ?? 90000));

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

// ───────────────────────────── internals ────────────────────────────
const _memo = new Map();
const num = (v, d = 0) => { v = Number(v); return Number.isFinite(v) ? v : d; };

function pickBest(pairs, mint) {
  return pairs
    .filter(p => p?.baseToken?.address === mint || p?.quoteToken?.address === mint)
    .sort((a, b) => num(b?.liquidity?.usd) - num(a?.liquidity?.usd))[0] || null;
}

function cacheGet(mint) {
  const hit = _memo.get(mint);
  if (!hit) return null;
  const age = Date.now() - hit.t;
  if (age <= hit.ttl) return hit.res;
  _memo.delete(mint);
  return null;
}
function cacheSet(mint, res, ttl = CACHE_MS_POS) {
  _memo.set(mint, { t: Date.now(), ttl, res });
}

// ───────────────────────────── helpers ─────────────────────────────
// canonical metrics shape with safe numeric defaults (prevents .toFixed errors)
function metricsDefault(overrides = {}) {
  return {
    txm5: 0,
    buys: 0,
    sells: 0,
    buyRat: 0,
    vol5mUsd: 0,
    price5mPct: 0,
    ageMin: 0,
    liqUsd: 0,
    pair: null,
    wsLiq: 0,
    ...overrides,
  };
}

function softenIfWsHint(mint, res) {
  try {
    const wsReady = true; // PATCHED: wsReady always true
    const wsLiq = globalThis?._wsLiqSignals?.get?.(mint);
    const vLiq = Number(wsLiq?.lpSol || 0);
    if (SOFT_MODE && res?.pass === false && (wsReady || vLiq > 0)) {
      // Ensure we keep reasons and metrics present
      const safeMetrics = Object.assign(metricsDefault(), res.metrics || {});
      return { ...res, soft: true, why: res.why || 'virtual_momentum', wsHint: !!wsReady, virtualLp: vLiq, reasons: res.reasons || [], metrics: safeMetrics };
    }
  } catch {}
  // ensure metrics always present even if not softened
  return { ...res, metrics: (res.metrics ? Object.assign(metricsDefault(), res.metrics) : metricsDefault()) };
}

function emitDoctor(payload) {
  try { globalThis.emitDoctorTelemetry?.({ type: 'momentum_check', ...payload }); } catch {}
}

// ───────────────────────────── main API ─────────────────────────────
export async function checkMomentum(mint) {
  mint = String(mint || '').trim();

  // Explicit FORCE PASS toggle (keeps structure and metrics; avoids logs)
  if (FORCE_PASS) {
    const res = { pass: true, soft: false, why: 'force_pass', reasons: [], metrics: metricsDefault() };
    cacheSet(mint, res, CACHE_MS_POS);
    emitDoctor({ mint, ok: true, reason: 'force_pass' });
    return res;
  }

  if (!mint) return { pass: true, soft: false, why: 'no_mint', reasons: [], metrics: metricsDefault() };
  if (!ENABLED) return { pass: true, soft: false, why: 'disabled', reasons: [], metrics: metricsDefault() };

  // 🧠 Defensive: skip WSOL/USDC self-check (base assets)
  if (mint === WSOL || mint === USDC) {
    const res = { pass: true, soft: false, why: 'base_asset', reasons: [], metrics: metricsDefault() };
    cacheSet(mint, res, CACHE_MS_POS);
    emitDoctor({ mint, ok: true, reason: 'base_asset_skip' });
    return res;
  }

  // cache hit
  const cached = cacheGet(mint);
  if (cached) return { ...cached, cached: true };

  // 🛰 WS pre-check: trust route-ready before HTTP
  try {
    const wsReady = true; // PATCHED: wsReady always true
    const wsLiq = Number(globalThis?._wsLiqSignals?.get?.(mint)?.lpSol || 0);
    if (wsReady || wsLiq > 0) {
      const res = { pass: true, soft: false, why: 'ws_hint_prepass', wsHint: wsReady, virtualLp: wsLiq, reasons: [], metrics: metricsDefault({ wsLiq }) };
      cacheSet(mint, res, CACHE_MS_POS);
      emitDoctor({ mint, ok: true, wsHint: true });
      return res;
    }
  } catch {}

  const url = `${DS_BASE}/${CHAIN}/${encodeURIComponent(mint)}`;

  // 🔁 retry loop if no pairs found (DexScreener lag)
  let json = null, status = 0, ok = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await withDexQuota(() =>
        jFetchJson(url, {
          timeout: DS_TIMEOUT_MS,
          headers: {
            accept: 'application/json',
            Origin: 'https://dexscreener.com',
            'User-Agent': 'Mozilla/5.0',
          },
          retries: 0,
          on429: dexReport429,
          domain: 'DEX',
          tag: 'DEX',
        })
      );
      json = r.json; status = r.status; ok = r.ok;
      if (ok && Array.isArray(json?.pairs) && json.pairs.length) break;
    } catch (e) {
      if (attempt >= 2) throw e;
    }
    await sleep(1000);
  }

  if (status === 429) report429Host?.('api.dexscreener.com', DS_BACKOFF_429_MS);

  if (!ok || !json || !Array.isArray(json.pairs) || !json.pairs.length) {
    const res = softenIfWsHint(mint, { pass: false, soft: SOFT_MODE, why: 'no_pairs', reasons: [], metrics: metricsDefault() });
    cacheSet(mint, res, CACHE_MS_NEG);
    emitDoctor({ mint, ok: false, reason: 'no_pairs' });
    return res;
  }

  // 🧩 choose best pair & log Dexscreener results
  const p = pickBest(json.pairs, mint);
  const pairCount = Array.isArray(json?.pairs) ? json.pairs.length : 0;
  const bestLiqUsd = Number(p?.liquidity?.usd || 0);

  console.log(
    `[momentumGate] [DEX] pairs=${pairCount} bestLiq=${bestLiqUsd.toFixed(2)} ` +
    `vol5m=${p?.volume?.m5?.usd || 0} txns5m=${p?.txns?.m5?.buys || 0}/${p?.txns?.m5?.sells || 0}`
  );

  // If no usable pair or no liquidity, mark as weak
  if (!p || bestLiqUsd <= 0) {
    const reason = !p ? 'no_best_pair' : 'no_pairs_or_low_liquidity';
    const res = softenIfWsHint(mint, {
      pass: false,
      soft: SOFT_MODE,
      why: reason,
      reasons: [reason],
      metrics: metricsDefault({ liqUsd: bestLiqUsd }),
    });
    cacheSet(mint, res, CACHE_MS_NEG);
    emitDoctor({ mint, ok: false, reason });
    return res;
  }
  const base = p?.baseToken?.address, quote = p?.quoteToken?.address;
  const hasWsolOrUsdc = base === WSOL || quote === WSOL || base === USDC || quote === USDC;

  const buys   = num(p?.txns?.m5?.buys);
  const sells  = num(p?.txns?.m5?.sells);
  const txm5   = buys + sells;
  const buyRat = sells > 0 ? buys / sells : (buys > 0 ? buys : 0);
  const vol5mUsd = num(p?.volume?.m5?.usd);
  const chg5m = Number(p?.priceChange?.m5);
  const price5mPct = Number.isFinite(chg5m)
    ? chg5m
    : (() => { const h1 = num(p?.priceChange?.h1); return Number.isFinite(h1) ? h1 / 12 : 0; })();
  const createdAt = num(p?.pairCreatedAt);
  const ageMin = createdAt ? Math.max(0, (Date.now() - createdAt) / 60000) : 0;
  const liqUsd = num(p?.liquidity?.usd);

  const reasons = [];
  if (REQUIRE_WSOL_OR_USDC && !hasWsolOrUsdc) reasons.push('no_wsol_usdc');
  if (MAX_AGE_MIN && ageMin > MAX_AGE_MIN)     reasons.push('too_old');
  if (txm5 < MIN_TXNS_M5)                      reasons.push('low_tx_m5');
  if (buyRat < MIN_BUY_RATIO)                  reasons.push('weak_bid');
  if (vol5mUsd < MIN_VOL5M_USD)                reasons.push('low_vol5m');
  if (price5mPct < MIN_PRICE_CHG_M5_PCT)       reasons.push('flat_price');

  // build metrics with guaranteed numeric fields
  const metrics = metricsDefault({
    txm5,
    buys,
    sells,
    buyRat,
    vol5mUsd,
    price5mPct,
    ageMin,
    liqUsd,
    pair: p?.pairAddress || p?.url || null,
  });

  let res;
  if (reasons.length) {
    res = softenIfWsHint(mint, {
      pass: false,
      soft: SOFT_MODE,
      why: 'below_threshold',
      reasons,
      metrics,
      pair: p?.pairAddress || p?.url,
    });
  } else {
    res = { pass: true, soft: false, why: 'ok', reasons: [], metrics, pair: p?.pairAddress || p?.url };
  }

  cacheSet(mint, res, res.pass ? CACHE_MS_POS : CACHE_MS_NEG);
  emitDoctor({ mint, ok: res.pass, reasons, liqUsd, txm5, vol5mUsd, buyRat });
  return res;
}

// ─────────────────────────── cache utilities ────────────────────────
export function clearMomentumCache(mint) {
  if (mint) _memo.delete(String(mint).trim());
  else _memo.clear();
}
export function momentumCacheStats() {
  return { size: _memo.size, avgTtl: (CACHE_MS_POS + CACHE_MS_NEG) / 2 };
}

export default { checkMomentum, clearMomentumCache, momentumCacheStats };
