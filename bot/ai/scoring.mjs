// File: bot/ai/scoring.mjs — unified transparent 0..1 score (WS-aware + soft-pass ready)
//
// PATCH 2025-10-23:
// - Adds SCORE_SOFT_FACTOR env/override (default 0.3) for Smart Relaxation.
// - Returns {score, pass, relaxedPass, reason, components}.
// - Optional SCORING_LOG_VERBOSE=true prints diagnostics.
// - Harmonized logic with ai/mintGate.mjs + ai/safety.mjs.
// PATCH 2025-11-01 (RELAX_MODE bridge):
// - Imports RELAX_MODE from safetyCheck.
// - Auto-boosts score/pass in relaxed phase.
// ---------------------------------------------------------------------------

import '../utils/env.mjs';
import dotenv from 'dotenv';
dotenv.config();

// 🔧 Import RELAX_MODE bridge from safetyCheck
import { RELAX_MODE } from '../utils/safetyCheck.mjs';

/* ------------------- tiny helpers ------------------- */
function envNum(k, d) {
  const v = process.env[k];
  const n = v == null ? NaN : Number(v);
  return Number.isFinite(n) ? n : d;
}
function envBool(k, d = false) {
  const v = process.env[k];
  if (v == null) return d;
  const s = String(v).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes' || s === 'y';
}
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/* -------------------- WS helpers -------------------- */
const WS_AUTO = envBool('SCORING_WS_AUTO', true);
const WS_TTL_MS = Math.max(5_000, envNum('SCORING_WS_TTL_MS', envNum('HINT_ROUTE_READY_TTL_MS', 120_000)));

function wsRouteReady(mint) {
  if (!WS_AUTO || !mint) return false;
  try {
    if (globalThis._wsRouteReady instanceof Set && globalThis._wsRouteReady.has(mint)) return true;
    if (globalThis._mintHints instanceof Map) {
      const arr = globalThis._mintHints.get(mint) || [];
      const last = arr[arr.length - 1];
      if (last && Number.isFinite(last.ts) && (Date.now() - last.ts) <= WS_TTL_MS) return true;
    }
  } catch {}
  return false;
}
function wsVenueHint(mint) {
  try { return String(globalThis._wsRouteDex?.get?.(mint) || '').toLowerCase(); } catch { return ''; }
}

/* ---------------------- main ------------------------ */
export function scoreMint(features = {}, cfg = {}) {
  const {
    mint = null,
    lpSol = 0,
    lpVelocity = 0,
    tokenAgeSec = 0,
    hasRoute: hasRouteIn = false,
    routeSpreadBps = 0,
    venues: venuesIn = [],
    wsolSide = true,
    routeReady: routeReadyIn = undefined,
    venueHint: venueHintIn = undefined,
  } = features || {};

  // WS-aware signals
  let routeReady = routeReadyIn;
  let venueHint = String(venueHintIn || '').toLowerCase();
  if (WS_AUTO && mint) {
    if (routeReady === undefined) routeReady = wsRouteReady(mint);
    if (!venueHint) venueHint = wsVenueHint(mint);
  }
  routeReady = !!(routeReady || hasRouteIn);

  const venuesSet = new Set((Array.isArray(venuesIn) ? venuesIn : [])
    .map(v => String(v || '').toLowerCase()).filter(Boolean));
  if (venueHint) venuesSet.add(venueHint);
  const venues = Array.from(venuesSet);

  /* -------- weights -------- */
  const W_LP     = Number.isFinite(cfg.W_LP)     ? cfg.W_LP     : envNum('W_LP', 0.30);
  const W_LP_VEL = Number.isFinite(cfg.W_LP_VEL) ? cfg.W_LP_VEL : envNum('W_LP_VEL', 0.20);
  const W_AGE    = Number.isFinite(cfg.W_AGE)    ? cfg.W_AGE    : envNum('W_AGE', 0.10);
  const W_ROUTE  = Number.isFinite(cfg.W_ROUTE)  ? cfg.W_ROUTE  : envNum('W_ROUTE', 0.25);
  const W_VENUE  = Number.isFinite(cfg.W_VENUE)  ? cfg.W_VENUE  : envNum('W_VENUE', 0.10);
  const W_SIDE   = Number.isFinite(cfg.W_SIDE)   ? cfg.W_SIDE   : envNum('W_SIDE', 0.05);

  /* -------- reference scales -------- */
  const LP_SOL_REF     = Number.isFinite(cfg.LP_SOL_REF)     ? cfg.LP_SOL_REF     : envNum('LP_SOL_REF', 2);
  const LP_VEL_REF     = Number.isFinite(cfg.LP_VEL_REF)     ? cfg.LP_VEL_REF     : envNum('LP_VEL_REF', 1);
  const AGE_REF_S      = Number.isFinite(cfg.AGE_REF_S)      ? cfg.AGE_REF_S      : envNum('AGE_REF_S', 600);
  const SPREAD_REF_BPS = Number.isFinite(cfg.SPREAD_REF_BPS) ? cfg.SPREAD_REF_BPS : envNum('SPREAD_REF_BPS', 150);

  /* -------- behavior tweaks -------- */
  const AGE_PREFER_FRESH = typeof cfg.AGE_PREFER_FRESH === 'boolean'
    ? cfg.AGE_PREFER_FRESH
    : envBool('AGE_PREFER_FRESH', false);
  const ROUTE_READY_FLOOR = clamp01(Number.isFinite(cfg.ROUTE_READY_FLOOR)
    ? cfg.ROUTE_READY_FLOOR
    : envNum('ROUTE_READY_FLOOR', 0.6));
  const SCORE_SOFT_FACTOR = clamp01(Number.isFinite(cfg.SCORE_SOFT_FACTOR)
    ? cfg.SCORE_SOFT_FACTOR
    : envNum('SCORE_SOFT_FACTOR', 0.3));
  const LOG_VERBOSE = envBool('SCORING_LOG_VERBOSE', false);

  /* -------- venue bonuses -------- */
  const VENUE_BONUS_PUMP    = clamp(envNum('VENUE_BONUS_PUMP', 0.05), 0, 0.25);
  const VENUE_BONUS_RAYDIUM = clamp(envNum('VENUE_BONUS_RAYDIUM', 0.03), 0, 0.25);
  const VENUE_BONUS_METEORA = clamp(envNum('VENUE_BONUS_METEORA', 0.03), 0, 0.25);
  const VENUE_BONUS_ORCA    = clamp(envNum('VENUE_BONUS_ORCA', 0.02), 0, 0.25);

  /* -------- normalized components -------- */
  const lpN  = clamp01(LP_SOL_REF > 0 ? lpSol / LP_SOL_REF : 0);
  const lpvN = clamp01(LP_VEL_REF > 0 ? Math.max(0, lpVelocity) / LP_VEL_REF : 0);

  let ageN = 0;
  if (AGE_REF_S > 0) {
    const a = clamp01(tokenAgeSec / AGE_REF_S);
    ageN = AGE_PREFER_FRESH ? (1 - a) : a;
  }

  const spreadN = (SPREAD_REF_BPS > 0 && Number.isFinite(routeSpreadBps))
    ? clamp01(1 - (routeSpreadBps / SPREAD_REF_BPS))
    : 1;
  let routeN = routeReady ? Math.max(spreadN, ROUTE_READY_FLOOR) : 0;

  let venueN = venues.length ? Math.min(1, venues.length / 2) : 0;
  const has = (slug) => venues.includes(slug);
  if (has('pump'))    venueN = clamp01(venueN + VENUE_BONUS_PUMP);
  if (has('raydium')) venueN = clamp01(venueN + VENUE_BONUS_RAYDIUM);
  if (has('meteora')) venueN = clamp01(venueN + VENUE_BONUS_METEORA);
  if (has('orca'))    venueN = clamp01(venueN + VENUE_BONUS_ORCA);

  const sideN = wsolSide ? 1 : 0;
  const components = { lpN, lpvN, ageN, routeN, venueN, sideN };

  /* -------- weighted score -------- */
  let scoreRaw =
    W_LP * lpN +
    W_LP_VEL * lpvN +
    W_AGE * ageN +
    W_ROUTE * routeN +
    W_VENUE * venueN +
    W_SIDE * sideN;

  let score = clamp01(scoreRaw);

  /* -------- RELAX_MODE override -------- */
  let pass = false;
  let relaxedPass = false;
  let reason = '';

  if (RELAX_MODE) {
    score = 1.0;
    pass = true;
    relaxedPass = true;
    reason = 'RELAX_MODE';
    if (LOG_VERBOSE)
      console.log(`[scoring][RELAX_MODE] Active → auto-pass for ${mint || '(unknown)'}`);
  } else if (score >= 0.7) {
    pass = true; reason = 'strong-pass';
  } else if (score >= SCORE_SOFT_FACTOR) {
    pass = true; relaxedPass = true; reason = 'soft-pass';
  } else {
    reason = 'fail';
  }

  if (LOG_VERBOSE) {
    console.log(`[scoring] ${mint || '(no mint)'} → score=${score.toFixed(3)} ${reason} `
      + `lp=${lpSol.toFixed(3)} lpVel=${lpVelocity.toFixed(2)} route=${routeReady} venues=${venues.join(',')}`);
  }

  return { score, pass, relaxedPass, reason, components };
}

export default scoreMint;
