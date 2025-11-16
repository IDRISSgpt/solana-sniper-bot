// File: bot/ai/safety.mjs
// Fast veto. Keep it lightweight; hard-veto only on denylist by default.
//
// PATCH (2025-10-23):
// - Auto-source WS route signals (_wsRouteReady/_mintHints/_wsRouteDex) with TTL
// - Soften LP/route requirements when live signals exist (configurable)
// - Pump-friendly relaxations (optional)
// - Venue allow/deny lists
// - Hard-pass allowlist override; keep hard-deny denylist
// - Smart Soft-Pass Bridge: SAFETY_ALLOW_SOFT_PASS + relaxedPass (harmonizes with mintGate)
//
// PATCH (2025-10-31):
// - Adds global RELAX_MODE bridge synchronized with mintGate & handleMint
// - Controlled via env RELAX_MODE=true (auto-pass everything except hard-deny)
// - Maintains full backward compatibility

import '../utils/env.mjs';
import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import path from 'path';

/* ----------------------------- tiny helpers ------------------------------ */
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
function parseList(v) {
  if (Array.isArray(v)) return v.map(x => String(x).trim()).filter(Boolean);
  if (v == null) return [];
  return String(v)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

/* --------------------------- WS signal helpers --------------------------- */
const WS_AUTO = envBool('SAFETY_WS_AUTO', true);
const WS_TTL_MS = Math.max(
  5_000,
  envNum('SAFETY_WS_TTL_MS', envNum('HINT_ROUTE_READY_TTL_MS', 120_000))
);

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
  try {
    const raw = globalThis._wsRouteDex?.get?.(mint);
    return raw ? String(raw).toLowerCase() : '';
  } catch { return ''; }
}

/* --------------------------- deny/allow handling -------------------------- */
function denylistPath() {
  const override = process.env.DENYLIST_PATH;
  if (override && fs.existsSync(override)) return override;
  return path.join(process.cwd(), 'data', 'denylist.json');
}
const MINT_ALLOWLIST = new Set(parseList(process.env.MINT_ALLOWLIST));

let _denyCache = { path: null, mtimeMs: 0, data: { mints: [], creators: [], programs: [] } };
function loadDenylist() {
  try {
    const p = denylistPath();
    const stat = fs.existsSync(p) ? fs.statSync(p) : null;
    if (!stat) return { mints: [], creators: [], programs: [] };

    if (_denyCache.path === p && _denyCache.mtimeMs === stat.mtimeMs) {
      return _denyCache.data;
    }
    const raw = fs.readFileSync(p, 'utf8');
    const json = JSON.parse(raw);
    const data = {
      mints: Array.isArray(json?.mints) ? json.mints : [],
      creators: Array.isArray(json?.creators) ? json.creators : [],
      programs: Array.isArray(json?.programs) ? json.programs : [],
    };
    _denyCache = { path: p, mtimeMs: stat.mtimeMs, data };
    return data;
  } catch {
    return { mints: [], creators: [], programs: [] };
  }
}

/* -------------------------- RELAX_MODE bridge ---------------------------- */
// Global flag recognized by mintGate & handleMint
export const RELAX_MODE = String(process.env.RELAX_MODE ?? 'false').toLowerCase() === 'true';

/* --------------------------------- API ----------------------------------- */
export function safetyCheck(features = {}, cfg = {}) {
  const {
    mint,
    creator,
    programId,
    lpSol = 0,
    tokenAgeSec = 0,
    hasRoute = false,
    venues = [],
    routeReady: routeReadyIn = undefined,
    venueHint: venueHintIn = undefined,
  } = features || {};

  // === RELAX_MODE override (auto-pass except hard-deny) ===
  if (RELAX_MODE) {
    const deny = loadDenylist();
    const hardDeny =
      (mint && deny.mints?.includes(mint)) ||
      (creator && deny.creators?.includes(creator)) ||
      (programId && deny.programs?.includes(programId));
    if (!hardDeny) {
      return { pass: true, relaxedPass: true, relaxReason: 'RELAX_MODE', reasons: ['RELAX_MODE'] };
    }
  }

  let routeReady = routeReadyIn;
  let venueHint = String(venueHintIn || '').toLowerCase();
  if (WS_AUTO && mint) {
    if (routeReady === undefined) routeReady = wsRouteReady(mint);
    if (!venueHint) venueHint = wsVenueHint(mint);
  }
  routeReady = !!(routeReady || hasRoute);
  const pumpLike = !!venueHint && venueHint.includes('pump');

  const MIN_LP_SOL_BASE   = Number.isFinite(cfg.MIN_LP_SOL) ? cfg.MIN_LP_SOL : envNum('MIN_LP_SOL', 0.20);
  const MIN_TOKEN_AGE_S   = Number.isFinite(cfg.MIN_TOKEN_AGE_S) ? cfg.MIN_TOKEN_AGE_S : envNum('MIN_TOKEN_AGE_S', 0);
  const REQUIRE_ROUTE     = typeof cfg.REQUIRE_ROUTE === 'boolean' ? cfg.REQUIRE_ROUTE : envBool('REQUIRE_ROUTE', false);
  const SAFETY_SOFT       = typeof cfg.SAFETY_SOFT === 'boolean' ? cfg.SAFETY_SOFT : envBool('SAFETY_SOFT', true);
  const ALLOW_SOFT_PASS   = envBool('SAFETY_ALLOW_SOFT_PASS', true);

  const ALLOW_IF_ROUTE    = envBool('SAFETY_ALLOW_IF_ROUTE_READY', true);
  const ALLOW_IF_HINT     = envBool('SAFETY_ALLOW_IF_HINT', true);
  const MIN_LP_ON_ROUTE   = envNum('SAFETY_MIN_LP_SOL_ROUTE', Math.max(0, MIN_LP_SOL_BASE * 0.10));
  const MIN_LP_ON_HINT    = envNum('SAFETY_MIN_LP_SOL_HINT',  Math.max(0, MIN_LP_SOL_BASE * 0.25));
  const PUMP_MIN_LP_SOL   = envNum('SAFETY_PUMP_MIN_LP_SOL', 0.0);

  const VENUE_ALLOW = parseList(cfg.VENUE_ALLOW?.length ? cfg.VENUE_ALLOW : process.env.VENUE_ALLOW);
  const VENUE_DENY  = parseList(cfg.VENUE_DENY?.length ? cfg.VENUE_DENY  : process.env.VENUE_DENY);

  const deny = loadDenylist();
  const reasons = [];

  if (mint && MINT_ALLOWLIST.has(mint)) reasons.push('allowlist_mint');
  if (mint && deny.mints?.includes(mint)) reasons.push('denylist_mint');
  if (creator && deny.creators?.includes(creator)) reasons.push('denylist_creator');
  if (programId && deny.programs?.includes(programId)) reasons.push('denylist_program');

  const venuesNorm = Array.isArray(venues) ? venues.map(v => String(v).toLowerCase()).filter(Boolean) : [];
  if (VENUE_ALLOW.length && venuesNorm.length) {
    const ok = venuesNorm.some(v => VENUE_ALLOW.includes(v));
    if (!ok) reasons.push('venue_not_allowed');
  }
  if (VENUE_DENY.length && venuesNorm.length) {
    const blocked = venuesNorm.some(v => VENUE_DENY.includes(v));
    if (blocked) reasons.push('venue_denied');
  }

  let minLp = MIN_LP_SOL_BASE;
  if (ALLOW_IF_ROUTE && routeReady) minLp = Math.min(minLp, MIN_LP_ON_ROUTE);
  else if (ALLOW_IF_HINT && venueHint) minLp = Math.min(minLp, MIN_LP_ON_HINT);
  if (pumpLike) minLp = Math.min(minLp, PUMP_MIN_LP_SOL);

  if (lpSol < minLp) reasons.push('lp_too_low');
  if (tokenAgeSec < Math.max(0, MIN_TOKEN_AGE_S)) reasons.push('token_too_new');
  if (REQUIRE_ROUTE && !routeReady) reasons.push('no_route');

  const hardReasons = reasons.filter(r =>
    r === 'denylist_mint' || r === 'denylist_creator' || r === 'denylist_program'
  );
  const onAllow = mint && MINT_ALLOWLIST.has(mint);
  const passSoft = SAFETY_SOFT ? true : reasons.length === 0;
  let pass = hardReasons.length === 0 && (onAllow ? true : passSoft);
  let relaxedPass = false;
  let relaxReason = '';

  if (!pass && ALLOW_SOFT_PASS) {
    const relaxable = lpSol >= minLp * 0.3 || routeReady || venueHint;
    if (relaxable) {
      pass = true;
      relaxedPass = true;
      relaxReason = 'soft-pass';
      reasons.push('SMART_RELAX_PASS');
    }
  }

  return { pass, relaxedPass, relaxReason, reasons };
}

export default safetyCheck;
