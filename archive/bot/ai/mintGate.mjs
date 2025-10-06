// File: bot/ai/mintGate.mjs
// Heuristic "is this mint worth touching now?" gate with momentum integration.
// Backward compatible exports: isLikelyTradable(args), evaluateMintGate(args)
// Extra helpers: evaluateMintGateFromDex(mint, snapshot, extras), getMintGateParams(),
//                setMintGateOverrides(partial)
//
// NEW: Momentum-aware scoring based on your .env knobs:
//   MOMENTUM_ENABLED=true
//   MOMENTUM_MIN_TXNS_M5, MOMENTUM_MIN_BUY_RATIO, MOMENTUM_MIN_VOL5M_USD, MOMENTUM_MIN_PRICE_M5
//   MOMENTUM_MAX_AGE_MIN, MOMENTUM_REQUIRE_WSOL_OR_USDC
//
// Softens liquidity/age gates when `routeReady` or a strong `venueHint` exists,
// while still blocking obvious traps (transfer hook / freeze auth).
//
// Inputs (evaluateMintGate):
//   hasLiquidity: boolean
//   initialLiquiditySol: number
//   poolOpenedMsAgo: number (ms, -1 if unknown)
//   transferHook: boolean
//   freezeAuth: boolean
//   creatorsCount: number
//   routeReady?: boolean
//   venueHint?: 'pump'|'meteora'|'raydium'|'orca'|...
//   momentum?: { txnsM5, buyRatio, vol5mUsd, priceM5, ageMin, hasWsolOrUsdc }
//

/* ------------------ tiny helpers ------------------ */
function num(v, d){ const n=Number(v); return Number.isFinite(n) ? n : d; }
function clamp(x, lo, hi){ return Math.max(lo, Math.min(hi, x)); }
function bool(v, d){
  if (typeof v === 'boolean') return v;
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return d;
  if (s === 'true') return true;
  if (s === 'false') return false;
  const n = Number(s.replace('%',''));
  if (!Number.isFinite(n)) return d;
  return (s.includes('%') || n > 1) ? (n/100) > 0 : n > 0;
}
const nz = (v, d) => (v === undefined || v === null ? d : v);

/* ------------------ mode defaults ------------------ */
const MODE = String(process.env.MINT_GATE_MODE || 'balanced').toLowerCase();
const MODE_DEFAULTS = {
  aggressive: { MIN_LIQ_SOL: 2.0,  MIN_AGE_MS: 8000,  MAX_CREATORS: 2, SCORE_THRESHOLD: 4, ALLOW_TRANSFER_HOOK:false, ALLOW_FREEZE_AUTH:false },
  balanced:   { MIN_LIQ_SOL: 0.5,  MIN_AGE_MS: 3000,  MAX_CREATORS: 4, SCORE_THRESHOLD: 3, ALLOW_TRANSFER_HOOK:false, ALLOW_FREEZE_AUTH:false },
  relaxed:    { MIN_LIQ_SOL: 0.05, MIN_AGE_MS: 0,     MAX_CREATORS: 8, SCORE_THRESHOLD: 2, ALLOW_TRANSFER_HOOK:false, ALLOW_FREEZE_AUTH:false },
};
const BASE = MODE_DEFAULTS[MODE] || MODE_DEFAULTS.balanced;

/* --------------- runtime overrides --------------- */
function ovNum(key, def){ const v = globalThis?.mintGateOverrides?.[key]; return Number.isFinite(Number(v)) ? Number(v) : def; }
function ovBool(key, def){ const v = globalThis?.mintGateOverrides?.[key]; return (v===true || v===false) ? v : def; }
export function setMintGateOverrides(partial={}){ globalThis.mintGateOverrides = { ...(globalThis.mintGateOverrides||{}), ...partial }; return { ...globalThis.mintGateOverrides }; }

/* --------------- params resolver ----------------- */
function getMomentumParams() {
  return {
    ENABLED: bool(process.env.MOMENTUM_ENABLED, true),
    MIN_TXNS_M5: num(process.env.MOMENTUM_MIN_TXNS_M5, 40),
    MIN_BUY_RATIO: num(process.env.MOMENTUM_MIN_BUY_RATIO, 1.2),
    MIN_VOL5M_USD: num(process.env.MOMENTUM_MIN_VOL5M_USD, 1500),
    MIN_PRICE_M5: num(process.env.MOMENTUM_MIN_PRICE_M5, 1.5), // price multiple vs 5m low
    MAX_AGE_MIN: num(process.env.MOMENTUM_MAX_AGE_MIN, 240),
    REQUIRE_WSOL_OR_USDC: bool(process.env.MOMENTUM_REQUIRE_WSOL_OR_USDC, true),
  };
}
function getMintGateParams() {
  const mp = getMomentumParams();
  const p = {
    // Hard switches
    DISABLE:      ovBool('MINT_GATE_DISABLE',      bool(process.env.MINT_GATE_DISABLE, false)),
    FORCE_TRUE:   ovBool('MINT_GATE_FORCE_TRUE',   bool(process.env.MINT_GATE_FORCE_TRUE, false)),

    // Thresholds
    MIN_LIQ_SOL:  ovNum ('MG_MIN_LIQ_SOL',         num(process.env.MG_MIN_LIQ_SOL, BASE.MIN_LIQ_SOL)),
    MIN_AGE_MS:   ovNum ('MG_MIN_AGE_MS',          num(process.env.MG_MIN_AGE_MS, BASE.MIN_AGE_MS)),
    MAX_CREATORS: Math.max(1, ovNum('MG_MAX_CREATORS', num(process.env.MG_MAX_CREATORS, BASE.MAX_CREATORS))),
    SCORE_THRESHOLD: Math.max(1, ovNum('MG_SCORE_THRESHOLD', num(process.env.MG_SCORE_THRESHOLD, BASE.SCORE_THRESHOLD))),

    // Risk flags
    ALLOW_TRANSFER_HOOK: ovBool('MG_ALLOW_TRANSFER_HOOK', bool(process.env.MG_ALLOW_TRANSFER_HOOK, BASE.ALLOW_TRANSFER_HOOK)),
    ALLOW_FREEZE_AUTH:   ovBool('MG_ALLOW_FREEZE_AUTH',   bool(process.env.MG_ALLOW_FREEZE_AUTH,   BASE.ALLOW_FREEZE_AUTH)),

    // Soft behavior
    TREAT_UNKNOWN_AGE_AS_NEUTRAL: ovBool('MG_UNKNOWN_AGE_NEUTRAL', bool(process.env.MG_UNKNOWN_AGE_NEUTRAL, true)),
    REQUIRE_HAS_LIQ:              ovBool('MG_REQUIRE_HAS_LIQ',     bool(process.env.MG_REQUIRE_HAS_LIQ, true)),

    // Signal softeners
    ALLOW_IF_ROUTE_READY: ovBool('MG_ALLOW_IF_ROUTE_READY', bool(process.env.MG_ALLOW_IF_ROUTE_READY, true)),
    ALLOW_IF_HINT:        ovBool('MG_ALLOW_IF_HINT',        bool(process.env.MG_ALLOW_IF_HINT, true)),

    // Alternate thresholds when signals exist
    MIN_LIQ_SOL_ROUTE: ovNum('MG_MIN_LIQ_SOL_ROUTE', num(process.env.MG_MIN_LIQ_SOL_ROUTE, Math.max(0, (BASE.MIN_LIQ_SOL||0.5) * 0.10))),
    MIN_LIQ_SOL_HINT:  ovNum('MG_MIN_LIQ_SOL_HINT',  num(process.env.MG_MIN_LIQ_SOL_HINT,  Math.max(0, (BASE.MIN_LIQ_SOL||0.5) * 0.25))),

    // Positive signal weights
    ROUTE_READY_WEIGHT: clamp(ovNum('MG_ROUTE_READY_WEIGHT', num(process.env.MG_ROUTE_READY_WEIGHT, 1.2)), 0, 3),
    HINT_WEIGHT:        clamp(ovNum('MG_HINT_WEIGHT',        num(process.env.MG_HINT_WEIGHT, 0.8)), 0, 3),

    // Momentum attach
    MOMENTUM: mp,
    MOMENTUM_WEIGHT: clamp(num(process.env.MG_MOMENTUM_WEIGHT, 1.5), 0, 4),
  };
  return p;
}
export { getMintGateParams };

/* --------------- momentum scoring ---------------- */
function scoreMomentum(m = {}, p = getMintGateParams()) {
  const mp = p.MOMENTUM;
  if (!mp.ENABLED) return { ok: true, score: 0, reasons: ['MOMO_DISABLED'] };

  const tx = num(m.txnsM5, -1);
  const br = num(m.buyRatio, -1);
  const vv = num(m.vol5mUsd, -1);
  const pr = num(m.priceM5, -1); // price multiple vs 5m low
  const ageMin = num(m.ageMin, -1);
  const hasCoreQuote = !!m.hasWsolOrUsdc;

  const reasons = [];
  let ok = true;
  let s = 0;

  // Hard-ish filters
  if (tx >= 0 && tx < mp.MIN_TXNS_M5) { ok = false; reasons.push(`MOMO_TXNS_LOW(${tx}<${mp.MIN_TXNS_M5})`); }
  if (br >= 0 && br < mp.MIN_BUY_RATIO) { ok = false; reasons.push(`MOMO_BUY_RATIO_LOW(${br}<${mp.MIN_BUY_RATIO})`); }
  if (vv >= 0 && vv < mp.MIN_VOL5M_USD) { ok = false; reasons.push(`MOMO_VOL5M_LOW(${vv}<${mp.MIN_VOL5M_USD})`); }
  if (pr >= 0 && pr < mp.MIN_PRICE_M5) { ok = false; reasons.push(`MOMO_PRICE_IMPULSE_LOW(${pr}<${mp.MIN_PRICE_M5})`); }
  if (ageMin >= 0 && ageMin > mp.MAX_AGE_MIN) { ok = false; reasons.push(`MOMO_TOO_OLD(${ageMin}>${mp.MAX_AGE_MIN}m)`); }
  if (mp.REQUIRE_WSOL_OR_USDC && !hasCoreQuote) { ok = false; reasons.push('MOMO_REQUIRE_WSOL_OR_USDC'); }

  // Soft scores (only if metrics present)
  if (tx >= 0) s += clamp((tx / (mp.MIN_TXNS_M5 || 1)), 0, 3) * 0.4;
  if (br >= 0) s += clamp((br / (mp.MIN_BUY_RATIO || 1)), 0, 3) * 0.6;
  if (vv >= 0) s += clamp(Math.log10(1 + vv) / Math.log10(1 + mp.MIN_VOL5M_USD), 0, 2) * 0.4;
  if (pr >= 0) s += clamp((pr - 1) / Math.max(0.5, (mp.MIN_PRICE_M5 - 1)), 0, 2) * 0.4;

  return { ok, score: s * p.MOMENTUM_WEIGHT, reasons: reasons.length ? reasons : ['MOMO_OK'] };
}

/* ------------------------- main evaluator ------------------------- */
export function evaluateMintGate(args = {}) {
  const {
    hasLiquidity,
    poolOpenedMsAgo,
    transferHook,
    freezeAuth,
    initialLiquiditySol,
    creatorsCount,
    routeReady = false,
    venueHint = '',
    momentum = null, // { txnsM5, buyRatio, vol5mUsd, priceM5, ageMin, hasWsolOrUsdc }
  } = args;

  const p = getMintGateParams();
  const reasons = [];

  if (p.DISABLE || p.FORCE_TRUE) {
    return { ok: true, score: 999, threshold: 0, reasons: ['DISABLED_OR_FORCED'], inputs: args, params: p };
  }

  let score = 0;

  // Positive bias for live signals
  const hasHint = typeof venueHint === 'string' && venueHint.trim().length > 0;
  if (routeReady && p.ROUTE_READY_WEIGHT > 0) { score += p.ROUTE_READY_WEIGHT; reasons.push(`ROUTE_READY+${p.ROUTE_READY_WEIGHT}`); }
  if (hasHint && p.HINT_WEIGHT > 0)           { score += p.HINT_WEIGHT;       reasons.push(`HINT(${venueHint})+${p.HINT_WEIGHT}`); }

  // Fatal flags (unless allowed)
  if (transferHook && !p.ALLOW_TRANSFER_HOOK) { reasons.push('FAIL_TRANSFER_HOOK'); return { ok:false, score, threshold:p.SCORE_THRESHOLD, reasons, inputs:args, params:p }; }
  if (freezeAuth && !p.ALLOW_FREEZE_AUTH)     { reasons.push('FAIL_FREEZE_AUTH');   return { ok:false, score, threshold:p.SCORE_THRESHOLD, reasons, inputs:args, params:p }; }

  // Liquidity presence (soften if signals exist)
  const soften = (p.ALLOW_IF_ROUTE_READY && routeReady) || (p.ALLOW_IF_HINT && hasHint);
  if (p.REQUIRE_HAS_LIQ) {
    if (!hasLiquidity && !soften) { reasons.push('NO_LIQUIDITY'); return { ok:false, score, threshold:p.SCORE_THRESHOLD, reasons, inputs:args, params:p }; }
    if (!hasLiquidity && soften)  { reasons.push('LIQ_ABSENT_BUT_SIGNAL'); }
    if (hasLiquidity)             { score += 1; reasons.push('LIQ_PRESENT+1'); }
  } else {
    if (hasLiquidity) { score += 1; reasons.push('LIQ_PRESENT+1'); }
    else reasons.push('LIQ_ABSENT_NEUTRAL');
  }

  // Liquidity size (with alternate thresholds if softened)
  const liq = num(initialLiquiditySol, 0);
  const liqMin = routeReady && p.ALLOW_IF_ROUTE_READY ? p.MIN_LIQ_SOL_ROUTE
                : hasHint && p.ALLOW_IF_HINT ? p.MIN_LIQ_SOL_HINT
                : p.MIN_LIQ_SOL;
  if (liq >= liqMin) { score += 1; reasons.push(`LIQ_OK(${liq}>=${liqMin})+1`); }
  else reasons.push(`LIQ_LOW(${liq}<${liqMin})`);

  // Age
  const age = num(poolOpenedMsAgo, -1);
  if (age >= 0) {
    if (age >= p.MIN_AGE_MS) { score += 1; reasons.push(`AGE_OK(${age}>=${p.MIN_AGE_MS})+1`); }
    else reasons.push(`AGE_TOO_FRESH(${age}<${p.MIN_AGE_MS})`);
  } else {
    if (p.TREAT_UNKNOWN_AGE_AS_NEUTRAL) reasons.push('AGE_UNKNOWN_NEUTRAL');
    else { reasons.push('AGE_UNKNOWN_FAIL'); return { ok:false, score, threshold:p.SCORE_THRESHOLD, reasons, inputs:args, params:p }; }
  }

  // Creators
  const creators = Math.max(0, num(creatorsCount, 1));
  if (creators <= p.MAX_CREATORS) { score += 1; reasons.push(`CREATORS_OK(${creators}<=${p.MAX_CREATORS})+1`); }
  else reasons.push(`CREATORS_HIGH(${creators}>${p.MAX_CREATORS})`);

  // Momentum (adds score and can fail if blatantly weak)
  const momo = scoreMomentum(momentum || {}, p);
  score += momo.score;
  reasons.push(...momo.reasons);

  const ok = score >= p.SCORE_THRESHOLD && (momo.ok || soften);
  if (!ok) reasons.push('SCORE_BELOW_THRESHOLD');

  return { ok, score, threshold: p.SCORE_THRESHOLD, reasons, inputs: args, params: p };
}

/* --------------------- convenience adapters --------------------- */
export function isLikelyTradable(args = {}) {
  try { return evaluateMintGate(args).ok; } catch { return true; }
}

/**
 * Evaluate directly from a Dexscreener-like snapshot.
 *   snapshot: {
 *     lpBest, txnsM5, buyRatio, vol5mUsd, priceM5, ageMin,
 *     hasMeteoraWsPair?, hasRaydiumPair?, hasOrcaPair?, hasPumpPair?,
 *     hasWsolOrUsdc?
 *   }
 *   extras: { poolOpenedMsAgo, transferHook, freezeAuth, creatorsCount, routeReady, venueHint }
 */
export function evaluateMintGateFromDex(mint, snapshot = {}, extras = {}) {
  const hint =
    extras.venueHint ||
    (snapshot.hasPumpPair ? 'pump' :
     snapshot.hasMeteoraWsPair ? 'meteora' :
     snapshot.hasRaydiumPair ? 'raydium' :
     snapshot.hasOrcaPair ? 'orca' : '');

  const momentum = {
    txnsM5: num(snapshot.txnsM5, -1),
    buyRatio: num(snapshot.buyRatio, -1),
    vol5mUsd: num(snapshot.vol5mUsd, -1),
    priceM5: num(snapshot.priceM5, -1),
    ageMin: num(snapshot.ageMin, -1),
    hasWsolOrUsdc: !!snapshot.hasWsolOrUsdc,
  };

  return evaluateMintGate({
    hasLiquidity: num(snapshot.lpBest, 0) > 0,
    initialLiquiditySol: num(snapshot.lpBest, 0),
    poolOpenedMsAgo: nz(extras.poolOpenedMsAgo, snapshot.ageMin >= 0 ? snapshot.ageMin*60*1000 : -1),
    transferHook: !!extras.transferHook,
    freezeAuth: !!extras.freezeAuth,
    creatorsCount: nz(extras.creatorsCount, 1),
    routeReady: !!extras.routeReady,
    venueHint: hint,
    momentum,
  });
}

// expose overrides getter for debugging if needed
export function getMintGateOverrides(){ return { ...(globalThis?.mintGateOverrides || {}) }; }
