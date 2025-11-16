// File: bot/ai/mintGate.mjs
// Heuristic "is this mint worth touching now?" gate with momentum + WS-signal integration.
// Smart Relaxation + Momentum v3 Patch (2025-10-23A Diagnostic)
// Silent diagnostic logging patch (2025-10-28)
// RELAX_MODE Bridge Finalization (2025-11-01) — harmonized with safety.mjs
// JUP Option C Patch (2025-11-03) — adds defensive guard + detailed logging identical to wsLiqProbe
// ---------------------------------------------------------------------------

import { buildJupHeaders } from '../utils/env.mjs';
import '../utils/env.mjs';
import dotenv from 'dotenv';
import fetch from 'node-fetch';
import fs from 'fs';
import path from 'path';
dotenv.config();

// 🔧 Import RELAX_MODE flag from safetyCheck
import { RELAX_MODE } from '../utils/safetyCheck.mjs';

/* ------------------ tiny helpers ------------------ */
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }
function bool(v, d) {
  if (typeof v === 'boolean') return v;
  if (v === undefined || v === null) return d;
  const s = String(v).trim().toLowerCase();
  if (!s) return d;
  if (['true','1','yes','y','on'].includes(s)) return true;
  if (['false','0','no','n','off'].includes(s)) return false;
  const n = Number(s.endsWith('%') ? s.slice(0,-1) : s);
  if (Number.isFinite(n)) return s.endsWith('%') ? (n/100)>0 : n>0;
  return d;
}
const nz = (v, d) => (v === undefined || v === null ? d : v);

/* ================= Telemetry ================= */
const TELEMETRY_ENABLED = String(process.env.TELEMETRY_ENABLED || 'false').toLowerCase() === 'true';
let _telemetry = null;
async function emitTelemetrySafe(event, payload = {}) {
  if (!TELEMETRY_ENABLED) return;
  try {
    if (!_telemetry) _telemetry = await import('../../tools/telemetry.mjs').catch(() => null);
    await _telemetry?.emitTelemetry?.(event, payload).catch?.(() => {});
  } catch {}
}

/* ------------------ Smart Relaxation ------------------ */
export const MINTGATE_RELAX = {
  LP_MIN_SOL: 0.01,
  MOMENTUM_MIN_TXNS_M5: 15,
  MOMENTUM_MIN_BUY_RATIO: 1.0,
  MOMENTUM_MIN_VOL5M_USD: 200,
  MAX_AGE_MIN: 480,
  SCORE_RELAX_FACTOR: 0.3,
};
export function relaxedGateDecision(gate) {
  if (!gate) return { ok: false, reason: 'no-gate' };
  if (gate.ok) return { ok: true, reason: 'pass' };
  const relaxed = gate.score >= gate.threshold * MINTGATE_RELAX.SCORE_RELAX_FACTOR;
  return { ok: relaxed, reason: relaxed ? 'soft-pass' : 'fail' };
}

/* ------------------ WS signal helpers ------------------ */
const WS_AUTO = bool(process.env.MG_AUTO_WS_SIGNALS, true);
const WS_TTL_MS = Math.max(5_000, num(process.env.MG_WS_TTL_MS, num(process.env.HINT_ROUTE_READY_TTL_MS, 120_000)));
const TRUST_HINTS_IF_SET = bool(process.env.MG_TRUST_HINTS_IF_SET, true);
function wsRouteReady(mint) {
  try {
    if (!WS_AUTO || !mint) return false;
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
  try { return String(globalThis._wsRouteDex?.get?.(mint) || '').toLowerCase(); }
  catch { return ''; }
}

/* ------------------ Mode defaults ------------------ */
const MODE = String(process.env.MINT_GATE_MODE || 'relaxed').toLowerCase();
const MODE_DEFAULTS = {
  aggressive: { MIN_LIQ_SOL: 1.0,  MIN_AGE_MS: 8000, MAX_CREATORS: 2, SCORE_THRESHOLD: 2 },
  balanced:   { MIN_LIQ_SOL: 0.2,  MIN_AGE_MS: 3000, MAX_CREATORS: 4, SCORE_THRESHOLD: 2 },
  relaxed:    { MIN_LIQ_SOL: 0.01, MIN_AGE_MS: 0,    MAX_CREATORS: 8, SCORE_THRESHOLD: 1.5 },
};
const BASE = MODE_DEFAULTS[MODE] || MODE_DEFAULTS.relaxed;

/* --------------- runtime overrides --------------- */
function ovNum(key, def) { const v = globalThis?.mintGateOverrides?.[key]; return Number.isFinite(Number(v)) ? Number(v) : def; }
function ovBool(key, def) { const v = globalThis?.mintGateOverrides?.[key]; return (v === true || v === false) ? v : def; }
export function setMintGateOverrides(partial = {}) {
  globalThis.mintGateOverrides = { ...(globalThis.mintGateOverrides || {}), ...partial };
  return { ...globalThis.mintGateOverrides };
}

/* ---------------- Momentum / Budget logic ---------------- */
function getWalletBudgetFactor() {
  const bal = num(process.env.WALLET_BAL_EST || 2.2, 1);
  if (bal < 1) return 0.7;
  if (bal < 3) return 1.0;
  if (bal < 10) return 1.3;
  return 1.6;
}
function getMomentumParams() {
  const base = getWalletBudgetFactor();
  return {
    ENABLED: bool(process.env.MOMENTUM_ENABLED, true),
    MIN_TXNS_M5: num(process.env.MOMENTUM_MIN_TXNS_M5, MINTGATE_RELAX.MOMENTUM_MIN_TXNS_M5 * base),
    MIN_BUY_RATIO: num(process.env.MOMENTUM_MIN_BUY_RATIO, 0.9),
    MIN_VOL5M_USD: num(process.env.MOMENTUM_MIN_VOL5M_USD, 200 * base),
    MIN_PRICE_M5: num(process.env.MOMENTUM_MIN_PRICE_M5, 1.1),
    MAX_AGE_MIN: num(process.env.MOMENTUM_MAX_AGE_MIN, MINTGATE_RELAX.MAX_AGE_MIN),
    REQUIRE_WSOL_OR_USDC: bool(process.env.MOMENTUM_REQUIRE_WSOL_OR_USDC, true),
    WEIGHT_MULT: base,
  };
}
export function getMintGateParams() {
  const mp = getMomentumParams();
  const p = {
    DISABLE: ovBool('MINT_GATE_DISABLE', bool(process.env.MINT_GATE_DISABLE, false)),
    FORCE_TRUE: ovBool('MINT_GATE_FORCE_TRUE', bool(process.env.MINT_GATE_FORCE_TRUE, false)),
    MIN_LIQ_SOL: ovNum('MG_MIN_LIQ_SOL', num(process.env.MG_MIN_LIQ_SOL, BASE.MIN_LIQ_SOL)),
    MIN_AGE_MS: ovNum('MG_MIN_AGE_MS', num(process.env.MG_MIN_AGE_MS, BASE.MIN_AGE_MS)),
    MAX_CREATORS: Math.max(1, ovNum('MG_MAX_CREATORS', num(process.env.MG_MAX_CREATORS, BASE.MAX_CREATORS))),

    SCORE_THRESHOLD: Math.max(0.5, ovNum('MG_SCORE_THRESHOLD', num(process.env.MG_SCORE_THRESHOLD, BASE.SCORE_THRESHOLD))),

    REQUIRE_HAS_LIQ: ovBool('MG_REQUIRE_HAS_LIQ', bool(process.env.MG_REQUIRE_HAS_LIQ, false)),
    ALLOW_IF_ROUTE_READY: ovBool('MG_ALLOW_IF_ROUTE_READY', bool(process.env.MG_ALLOW_IF_ROUTE_READY, true)),
    ALLOW_IF_HINT: ovBool('MG_ALLOW_IF_HINT', bool(process.env.MG_ALLOW_IF_HINT, true)),
    MIN_LIQ_SOL_ROUTE: ovNum('MG_MIN_LIQ_SOL_ROUTE', num(process.env.MG_MIN_LIQ_SOL_ROUTE, 0.002)),
    MIN_LIQ_SOL_HINT: ovNum('MG_MIN_LIQ_SOL_HINT', num(process.env.MG_MIN_LIQ_SOL_HINT, 0.003)),
    ROUTE_READY_WEIGHT: clamp(ovNum('MG_ROUTE_READY_WEIGHT', num(process.env.MG_ROUTE_READY_WEIGHT, 1.2)), 0, 3),
    HINT_WEIGHT: clamp(ovNum('MG_HINT_WEIGHT', num(process.env.MG_HINT_WEIGHT, 0.8)), 0, 3),
    MOMENTUM: mp,
    MOMENTUM_WEIGHT: clamp(num(process.env.MG_MOMENTUM_WEIGHT, mp.WEIGHT_MULT * 1.5), 0, 4),
    WS_AUTO, WS_TTL_MS, TRUST_HINTS_IF_SET,
    ALLOW_SOFT_PASS: bool(process.env.MG_ALLOW_SOFT_PASS, true),
  };
  return p;
}

/* ---------------- Liquidity fetch helpers ---------------- */
async function fetchDexLiquidity(mint) {
  try {
    const url = `https://api.dexscreener.com/latest/dex/tokens/${mint}`;
    const r = await fetch(url, { timeout: 5000 });
    if (!r.ok) throw new Error(`Dexscreener ${r.status}`);
    const j = await r.json();
    const pair = j.pairs?.[0];
    if (!pair) return { lpSol: 0, src: 'dex:none' };
    const lpUsd = num(pair.liquidity?.usd, 0);
    const priceUsd = num(pair.priceUsd, 0.01);
    const lpSol = priceUsd > 0 ? lpUsd / priceUsd / 2 : 0;
    return { lpSol, src: 'dex', raw: pair };
  } catch (e) { return { lpSol: 0, src: 'dex:err', err: String(e.message || e) }; }
}

/* ---------------- Jupiter Liquidity (Option C) ---------------- */
async function fetchJupLiquidity(mint) {
  try {
    const inputMint = 'So11111111111111111111111111111111111111112';
    let outputMint = mint;

    // --- JUP-DEFENSIVE START ---
    if (inputMint === outputMint) {
      console.warn(`[JUP-DEFENSIVE] inputMint === outputMint (${inputMint}); forcing output -> USDC`);
      outputMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    }
    // --- JUP-DEFENSIVE END ---

    const url = `https://api.jup.ag/swap/v1/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=1000000&slippageBps=2000`;

    // --- JUP-DEBUG START ---
    const headers = buildJupHeaders();
    const keyPrefix = headers["x-api-key"] ? headers["x-api-key"].slice(0, 6) : '(none)';
    const debugLine = `[${new Date().toISOString()}] [JUP-DEBUG-1] url=${url} keyPrefix=${keyPrefix}`;
    fs.appendFileSync(path.resolve('data', 'mintDebug.log'), debugLine + '\n');
    console.log(debugLine);
    // --- JUP-DEBUG END ---

    // unified headers
    const r = await fetch(url, { headers, timeout: 5000 });
    if (!r.ok) throw new Error(`Jup ${r.status}`);
    const j = await r.json();
    const outAmt = num(j?.outAmount, 0) / 1e9;
    const lpSol = outAmt > 0 ? outAmt : 0;
    return { lpSol, src: 'jup', raw: j };
  } catch (e) {
    return { lpSol: 0, src: 'jup:err', err: String(e.message || e) };
  }
}

/* --------------------- main evaluator --------------------- */
let _seen = 0, _passed = 0, _minuteSeen = 0, _minutePassed = 0;
export function evaluateMintGate(args = {}) {
  const p = getMintGateParams();
  const reasons = [];
  const mint = String(args.mintId || '').trim();

  // 🔧 Global RELAX_MODE override
  if (RELAX_MODE) {
    const relaxThreshold = Math.min(p.SCORE_THRESHOLD, 0.7);
    appendMintDebugLine(`[${new Date().toISOString()}] [mintGate][RELAX_MODE] Active → auto-pass for ${mint}`);
    (async () => { await emitTelemetrySafe('mintGate.relaxed', { mint, relaxMode: true }); })();
    _seen++; _passed++; _minuteSeen++; _minutePassed++;
    return { ok: true, score: 999, threshold: relaxThreshold, reasons: ['RELAX_MODE'], inputs: args, params: p };
  }

  if (process.env.MINT_GATE_DEBUG === 'true') {
    appendMintDebugLine(`[${new Date().toISOString()}] [mintGate][DEBUG_OVERRIDE] forcing ok=true`);
    return { ok: true, score: 999, threshold: 0, reasons: ['DEBUG_OVERRIDE'], inputs: args, params: p };
  }
  if (p.DISABLE) return { ok: true, score: 999, threshold: 0, reasons: ['DISABLED'], inputs: args, params: p };
  if (p.FORCE_TRUE) return { ok: true, score: 999, threshold: 0, reasons: ['FORCED_TRUE'], inputs: args, params: p };

  let { hasLiquidity, poolOpenedMsAgo, transferHook, freezeAuth,
        initialLiquiditySol, creatorsCount, routeReady, venueHint,
        momentum } = args;

  momentum = momentum || {};
  if (typeof momentum.score !== 'number' || !Number.isFinite(momentum.score)) momentum.score = 0;

  if (p.WS_AUTO && mint) {
    if (routeReady === undefined) routeReady = wsRouteReady(mint);
    if (venueHint === undefined || (p.TRUST_HINTS_IF_SET && !String(venueHint||'').trim()))
      venueHint = wsVenueHint(mint);
  }
  routeReady = !!routeReady;
  venueHint = String(venueHint || '').toLowerCase();
  const soften = (p.ALLOW_IF_ROUTE_READY && routeReady) || (p.ALLOW_IF_HINT && !!venueHint);

  if (p.REQUIRE_HAS_LIQ && !hasLiquidity && !soften) {
    reasons.push('NO_LIQUIDITY_HARD_FAIL');
    return { ok: false, score: 0, threshold: p.SCORE_THRESHOLD, reasons, inputs: args, params: p };
  }
  if (!hasLiquidity && soften) {
    reasons.push('LIQ_ABSENT_BUT_SIGNAL');
    hasLiquidity = true;
    initialLiquiditySol = initialLiquiditySol || 0.002;
  }

  const liq = num(initialLiquiditySol, 0);
  const liqMin = routeReady ? p.MIN_LIQ_SOL_ROUTE : (venueHint ? p.MIN_LIQ_SOL_HINT : p.MIN_LIQ_SOL);
  if (liq >= liqMin) reasons.push(`LP_OK(${liq}>=${liqMin})`);
  else if (soften) reasons.push(`LP_SOFTPASS(${liq}<${liqMin})`);
  else reasons.push(`LP_LOW(${liq}<${liqMin})`);

  const momoScore = num(momentum.score, 0) * p.MOMENTUM_WEIGHT;
  let score = Number.isFinite(momoScore) ? momoScore + (hasLiquidity ? 1 : 0) : 0.5;
  let ok = score >= p.SCORE_THRESHOLD || soften;

  if (!ok && p.ALLOW_SOFT_PASS) {
    const relax = relaxedGateDecision({ ok, score, threshold: p.SCORE_THRESHOLD });
    if (relax.ok) { ok = true; reasons.push('SMART_RELAX_PASS'); }
  }
  if (!ok) reasons.push('SCORE_BELOW_THRESHOLD');

  _seen++; if (ok) _passed++;
  _minuteSeen++; if (ok) _minutePassed++;

  appendMintDebugLine(`[${new Date().toISOString()}] [mintGate] ${mint} → LP=${liq.toFixed(3)} SOL | score=${score.toFixed(2)} | ok=${ok} | reasons=${reasons.join(', ')}`);
  if (_seen % 10 === 0)
    appendMintDebugLine(`[${new Date().toISOString()}] [mintGate][TRACE] ${_passed}/${_seen} passed (${((_passed/_seen)*100).toFixed(1)}%)`);

  (async () => {
    try {
      await emitTelemetrySafe('mintGate.evaluated', {
        mint, ok, score, threshold: p.SCORE_THRESHOLD, lp: liq,
        reasons, params: p, routeReady, venueHint, momentumScore: momoScore, mode: MODE,
      });
    } catch {}
  })();

  return { ok, score, threshold: p.SCORE_THRESHOLD, reasons, inputs: { ...args, routeReady, venueHint, mintId: mint }, params: p };
}

/* ---------------- minute summaries ---------------- */
let _lastMinute = Date.now();
let _last10 = Date.now();
setInterval(() => {
  const now = Date.now();
  const iso = new Date().toISOString();
  if (now - _lastMinute >= 60_000) {
    const rate = _minuteSeen > 0 ? ((_minutePassed / _minuteSeen) * 100).toFixed(1) : '0.0';
    appendMintDebugLine(`[${iso}] [INFO][mintGate] ⏱️ 1-min summary: ${_minutePassed}/${_minuteSeen} (${rate}%) passed`);
    emitTelemetrySafe('mintGate.minuteSummary', {
      seen: _minuteSeen, passed: _minutePassed, rate: Number(rate), mode: MODE,
    }).catch(() => {});
    _minuteSeen = 0; _minutePassed = 0; _lastMinute = now;
  }
  if (now - _last10 >= 600_000) {
    const totalRate = _seen > 0 ? ((_passed / _seen) * 100).toFixed(1) : '0.0';
    appendMintDebugLine(`[${iso}] [INFO][mintGate] 🧮 10-min total: ${_passed}/${_seen} (${totalRate}%) passed overall`);
    _last10 = now;
  }
}, 10_000);

/* --------------------- adapters --------------------- */
export async function evaluateMintGateFromDex(mint, snapshot = {}, extras = {}) {
  const hint =
    extras.venueHint ||
    (snapshot.hasPumpPair ? 'pump' :
     snapshot.hasMeteoraWsPair ? 'meteora' :
     snapshot.hasRaydiumPair ? 'raydium' :
     snapshot.hasOrcaPair ? 'orca' : '');
  let lpSol = num(snapshot.lpBest, 0);
  let liqSrc = 'snapshot';
  if (lpSol <= 0 && mint) {
    const dex = await fetchDexLiquidity(mint);
    if (dex.lpSol > 0) { lpSol = dex.lpSol; liqSrc = dex.src; }
    else {
      const jup = await fetchJupLiquidity(mint);
      if (jup.lpSol > 0) { lpSol = jup.lpSol; liqSrc = jup.src; }
    }
  }
  const autoRoute = WS_AUTO && mint ? wsRouteReady(mint) : !!extras.routeReady;
  const autoHint  = WS_AUTO && mint ? (hint || wsVenueHint(mint)) : hint;
  if (lpSol <= 0 && (autoRoute || autoHint)) { lpSol = 0.002; liqSrc = 'virtual:ws'; }

  const result = evaluateMintGate({
    hasLiquidity: lpSol > 0,
    initialLiquiditySol: lpSol,
    poolOpenedMsAgo: nz(extras.poolOpenedMsAgo, snapshot.ageMin >= 0 ? snapshot.ageMin * 60 * 1000 : -1),
    transferHook: !!extras.transferHook,
    freezeAuth: !!extras.freezeAuth,
    creatorsCount: nz(extras.creatorsCount, 1),
    routeReady: autoRoute,
    venueHint: autoHint,
    momentum: snapshot,
    mintId: mint,
  });

  appendMintDebugLine(`[${new Date().toISOString()}] [mintGate] ${mint} → LP=${lpSol.toFixed(3)} SOL (${liqSrc}) | score=${result.score.toFixed(2)}/${result.threshold} | ok=${result.ok}`);
  await emitTelemetrySafe('mintGate.fromDex', {
    mint, lpSol, liqSrc, ok: result.ok, score: result.score,
    threshold: result.threshold, routeReady: autoRoute, hint: autoHint,
  }).catch(() => {});
  return result;
}

/* --------------------- appender --------------------- */
const DATA_DIR = path.join(process.cwd(), 'data');
const LOG_FILE = path.join(DATA_DIR, 'mintDebug.log');
function appendMintDebugLine(line) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n', { encoding: 'utf8' });
  } catch (err) { console.error('[mintGate][appendMintDebugLine] failed:', err.message); }
}

/* --------------------- exports --------------------- */
export default {
  evaluateMintGate,
  evaluateMintGateFromDex,
  setMintGateOverrides,
  getMintGateParams,
  MINTGATE_RELAX,
  relaxedGateDecision,
};
