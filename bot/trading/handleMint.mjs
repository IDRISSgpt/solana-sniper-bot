// File: bot/trading/handleMint.mjs
/* Patch added 2025-10-28: AI_DEBUG_ALLOW_LOW_SCORE toggle (for test buys)
   Patch added 2025-11-03: WS-LIQ-PROBE → handleMint auto-trigger bridge */
/* PATCH (2025-11-07): Safe-enqueue loader added to avoid ReferenceError when
   enqueueMint was removed/renamed during refactor. This uses top-level await to
   attempt to import common queue modules (engineClient.mjs, mintQueue.mjs) and
   falls back to null when absent. The rest of the file is preserved. */
// ─────────────────────────────────────────────────────────────────────────────
// Pro-tier handleMint (live buys enabled)
// - Full buy pipeline with LP precheck, AI safety fallback, score filter,
//   exitability check, ROI probe, and bandit sizing.
// - Jupiter Pro-tier headers + 2-hop support
// - Telegram notify only on confirmed buys
// - Fully compatible with exitEngine autosell chain
// - 2025-10-22 Patch: MintGate integration for relaxed LP & momentum gate
// - 2025-10-23 Patch: Enhanced notify block (txid link, qty, escape safety)
// - 2025-10-24 Patch: MomentumGate pre-filter (soft-pass logic, live logs)
// - 2025-10-25 Patch: Removed hard LP skip, MintGate drives LP decision
// - 2025-10-27 Patch: Trace instrumentation for debugging (TRACE logs)
// - 2025-11-01 Patch: RELAX_MODE bypass for MomentumGate, MintGate, AI safety, scoring
// - 2025-11-03 Patch: WS-LIQ-PROBE event → auto-buy trigger bridge
// ─────────────────────────────────────────────────────────────────────────────

import '../utils/env.mjs';
import { log } from '../utils/logger.mjs';
import { jFetch } from '../utils/http.mjs';

// Unified Jupiter header + quote builder (REQUIRED)
import { buildFullQuotePackage } from '../utils/jupBase.mjs';

// Legacy jupClient dex mapping (still used in parts of the file)
import { mapOnlyDexes as mapOnlyDexesV6 } from "../utils/jupClient.mjs";

import { autoBuyToken } from '../utils/autoBuyREST.mjs';
import { canExit } from '../utils/venueRouterLadder.mjs';
import { checkTokenSafety } from '../utils/safetyCheck.mjs';
import { recordAttempt, addAttempt } from '../utils/attemptsTracker.mjs';
import { recordBuy, normalizeMint, fetchUiBalanceForMint } from '../../tools/positionsStore.mjs';
import { checkMomentum } from '../utils/momentumGate.mjs';
import { evaluateMintGateFromDex } from '../ai/mintGate.mjs';
import { RELAX_MODE } from '../utils/safetyCheck.mjs';
import { evaluateMint } from '../ai/bandit.mjs';
import { resolveMint as resolvePumpMint } from '../utils/pumpPortal.mjs';
import { sendTelegramMessage } from '../utils/telegramBot.mjs';


// --- Safe enqueueMint loader (prevents ReferenceError if module/export missing)
let enqueueMint = null;
try {
  const _m = await import('../utils/engineClient.mjs').catch(() => null);
  if (_m) {
    enqueueMint = _m.enqueueMint ?? _m.enqueue ?? null;
  }
} catch (e) { /* ignore */ }
if (!enqueueMint) {
  try {
    const _m2 = await import('../utils/mintQueue.mjs').catch(() => null);
    if (_m2) enqueueMint = _m2.enqueueMint ?? _m2.enqueue ?? null;
  } catch (e) { /* ignore */ }
}
// If still null, define a no-op to avoid ReferenceError and preserve behavior
if (!enqueueMint) enqueueMint = function () { /* noop enqueue fallback */ };

// ─────────────────────────────────────────────
// 🔍 DEBUG LOG HELPER (for mintDebug tracking)
// ─────────────────────────────────────────────
import fs from "fs";
import path from "path";
const _dbgFile = path.resolve(process.cwd(), "data", "mintDebug.log");
function _dbg(msg) {
  try {
    fs.appendFileSync(_dbgFile, `[${new Date().toISOString()}] [handleMint] ${msg}\n`);
  } catch (e) { console.warn("debug write fail", e.message); }
}

// === WS-LIQ ROUTE-READY BRIDGE ===
if (globalThis._wsLiqEventBus instanceof EventTarget) {
  globalThis._wsLiqEventBus.addEventListener("route-ready", (ev) => {
    try {
      const { mint, dex } = ev.detail || {};
      if (!mint) return;

      // Force immediate handleMint re-evaluation when first route hits
      console.log(`[handleMint] 🚦 route-ready from wsLiqProbe → ${mint} (${dex})`);
      enqueueMint?.(mint); // call existing mint queue function if present
      handleMint?.(mint);  // directly trigger buy evaluation if function exists

    } catch (err) {
      console.error(`[handleMint] route-ready bridge error:`, err);
    }
  });
} else {
  console.warn(`[handleMint] ⚠️ _wsLiqEventBus not ready at load time`);
}


// Patch the built-in log wrapper to always mirror to _dbg
const __oldL = globalThis.L || ((...args) => console.log(...args));
globalThis.L = (...a) => {
  try {
    const msg = a.map(x => typeof x === 'object' ? JSON.stringify(x) : String(x)).join(' ');
    _dbg(msg);
  } catch { }
  return __oldL(...a);
};

// ──────────────────────────────────────────────────────────────
// 🔁 WS-LIQ-PROBE bridge → auto-buy trigger
// ──────────────────────────────────────────────────────────────
try {
  globalThis._wsRouteReady = globalThis._wsRouteReady || new Set();
  globalThis._wsLiqEventBus = globalThis._wsLiqEventBus || new EventTarget();

  globalThis._wsLiqEventBus.addEventListener('route-ready', async (e) => {
    const mint = e?.detail?.mint;
    if (!mint) return;
    try {
      if (globalThis._recentMints?.has?.(mint)) return;
      globalThis._wsRouteReady.add(mint);
      log('TRACE', `[WS-TRIGGER] route-ready for ${mint}, firing handleMint()`);
      const { isMintCooling } = await import('../utils/rateLimiters.mjs');
      const cooling = await isMintCooling(mint);
      if (cooling) {
        log('TRACE', `[WS-TRIGGER] mint=${mint} cooling → skip auto-buy`);
        return;
      }
      await handleMint(mint);
    } catch (err) {
      log('ERROR', `[WS-TRIGGER] error on route-ready ${mint}: ${err?.message || err}`);
    }
  });
} catch (e) {
  log('TRACE', `[WS-TRIGGER] init error: ${e?.message || e}`);
}

function relaxedGateDecision(gate) {
  if (!gate) return { ok: true, reason: 'no-gate' };
  if (gate.ok) return { ok: true, reason: 'hard-pass' };
  const near = gate.score >= gate.threshold * 0.7;
  return near ? { ok: true, reason: 'soft-pass' } : { ok: false, reason: 'fail' };
}

let aiSafety = null;
let aiScore = null;
let bandit = null;
try { if (!aiSafety) aiSafety = await import('../ai/safety.mjs'); } catch { }
try { if (!aiScore) aiScore = await import('../ai/scoring.mjs'); } catch { }
try { if (!bandit) bandit = await import('../ai/bandit.mjs'); } catch { }


import {
  withJupQuotaForMint,
  reportNoRoute,
  reportNotTradable,
  jup429Hook,
  mintSetCooldown,
  isJupCooling
} from '../utils/rateLimiters.mjs';

import '../utils/telegramBot.mjs';

// <-- NEW import: DLMM LP approximator
import { getDlmmLpSol } from '../utils/meteoraSwapRaw.mjs';

// ──────────────────────────────────────────────────────────────
// Legacy Compatibility: NORMALIZEARGS shim
// ──────────────────────────────────────────────────────────────
function NORMALIZEARGS(input) {
  try {
    if (!input) return {};
    if (typeof input === 'string') return { mint: input.trim() };
    if (typeof input === 'object') {
      const out = { ...input };
      if (out.tokenMint && !out.mint) out.mint = out.tokenMint;
      if (out.amountLamports && !out.lamports) out.lamports = out.amountLamports;
      if (out.amountSol && !out.sol) out.sol = out.amountSol;
      return out;
    }
    return {};
  } catch {
    return {};
  }
}
globalThis.NORMALIZEARGS = NORMALIZEARGS;

const LS = (...a) => log(...a);
const L = (...a) => globalThis.L(...a);

// ------------------------------ Constants ------------------------------- */
const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const SLIPPAGE_BPS_ENV = Number(process.env.SLIPPAGE_BPS ?? 2500);
const SELL_SLIPPAGE_BPS = Number(process.env.SELL_SLIPPAGE_BPS ?? SLIPPAGE_BPS_ENV);
const JUP_MAX_ACCOUNTS = String(process.env.JUP_MAX_ACCOUNTS ?? 64);
const JUP_QUOTE_TIMEOUT_MS = Number(process.env.JUP_QUOTE_TIMEOUT_MS ?? 800);
const JUP_ALLOW_2HOP = String(process.env.JUP_ALLOW_2HOP ?? 'true') === 'true';
const NO_JUPITER = String(process.env.NO_JUPITER ?? 'false').toLowerCase() === 'true';

const DS_URL = (process.env.DS_URL_ABS || 'https://api.dexscreener.com/latest/dex/pairs/solana').replace(/\/+$/, '');
const DS_TIMEOUT_MS = Number(process.env.DS_TIMEOUT_MS ?? 2500);

const DEFAULT_BASE_BUY_SOL = Number(process.env.BUY_AMOUNT_SOL ?? 0.02);
const MIN_EXPECTED_EDGE_PCT = Number(process.env.MIN_EXPECTED_EDGE_PCT ?? 0.5);
const MIN_BUY_SCORE = Number(process.env.MIN_BUY_SCORE ?? 0.55);
const BANDIT_MAX_PER_MINT_SOL = Number(process.env.BANDIT_MAX_PER_MINT_SOL ?? 0.03);
const BANDIT_GLOBAL_CAP_SOL = Number(process.env.BANDIT_GLOBAL_CAP_SOL ?? 0.50);
const EXPLORE_RATE = Number(process.env.EXPLORE_RATE ?? 0.10);

const ENTRY_EXITABILITY_GATE = String(process.env.ENTRY_EXITABILITY_GATE ?? 'true') === 'true';
const EXITABILITY_MIN_ACCEPT_PCT = Number(process.env.EXITABILITY_MIN_ACCEPT_PCT ?? 85);

const COOLDOWN_NOT_TRADABLE_MS = Number(process.env.COOLDOWN_NOT_TRADABLE_MS ?? 180000);
const COOLDOWN_NO_ROUTE_MS = Number(process.env.COOLDOWN_NO_ROUTE_MS ?? 20000);

const SYMBOL_BLOCKLIST = ['USDC', 'USD', 'USDT', 'SOL', 'WSOL', 'JUP', 'JLP'];
const FORCE_ALLOW_BLOCKED_SYMBOLS = String(process.env.FORCE_ALLOW_BLOCKED_SYMBOLS ?? 'false') === 'true';

const POOL_MIN_LP_SOL = Number(process.env.POOL_MIN_LP_SOL ?? 0.05);

/* ------------------------------ Cooldowns ------------------------------- */
globalThis._recentMints = globalThis._recentMints || new Map();
function seenRecently(mint) {
  const now = Date.now(), cooldown = Number(process.env.MINT_COOLDOWN_MS ?? 45000);
  for (const [k, t] of globalThis._recentMints) if (now - t > cooldown) globalThis._recentMints.delete(k);
  const last = globalThis._recentMints.get(mint);
  if (last && now - last < cooldown) return true;
  globalThis._recentMints.set(mint, now); return false;
}

/* --------------------------- WS hints (route) --------------------------- */
const WS_READY = () => globalThis._wsRouteReady ?? (globalThis._wsRouteReady = new Set());
const WS_DEX = () => globalThis._wsRouteDex ?? (globalThis._wsRouteDex = new Map());
function wsRouteReady(m) { try { return WS_READY().has(m); } catch { return false; } }
function wsDexHint(m) { try { return WS_DEX().get(m) || 'General'; } catch { return 'General'; } }

/* ------------------------- Dexscreener + WS fallback -------------------- */
async function getLpApproxSol(mint) {
  try {
    const liveLiq = globalThis._wsLiqSignals?.get?.(mint);
    if (liveLiq && Number(liveLiq.lpSol) > 0) {
      return { approxSol: Number(liveLiq.lpSol), symbol: liveLiq.symbol ? String(liveLiq.symbol).toUpperCase() : null };
    }
    const res = await jFetch(`${DS_URL}/${mint}`, { timeoutMs: DS_TIMEOUT_MS, retries: 0, domain: 'DEX', tag: 'DEX' });
    if (!res.ok) return { approxSol: 0, symbol: null };
    const json = await res.json();
    const pairs = Array.isArray(json?.pairs) ? json.pairs : [];
    let best = 0, symbol = null;
    for (const p of pairs) {
      const base = p?.baseToken?.address, quote = p?.quoteToken?.address;
      if (base !== mint && quote !== mint) continue;
      if (base === WSOL) best = Math.max(best, Number(p?.liquidity?.base || 0));
      if (quote === WSOL) best = Math.max(best, Number(p?.liquidity?.quote || 0));
      const tk = base === mint ? p?.baseToken : p?.quoteToken;
      if (tk?.symbol && !symbol) symbol = String(tk.symbol).toUpperCase();
    }
    if (best <= 0 && liveLiq && Number(liveLiq.lpSol) > 0) return { approxSol: Number(liveLiq.lpSol), symbol: symbol || liveLiq.symbol };

    // --- NEW: attempt DLMM probe for better estimate (Option B hybrid)
    try {
      const dlmm = await getDlmmLpSol(mint).catch(() => 0);
      if (Number.isFinite(dlmm) && dlmm > best) {
        return { approxSol: Number(dlmm), symbol: symbol || null };
      }
    } catch (e) { }

    return { approxSol: best, symbol };
  } catch { return { approxSol: 0, symbol: null }; }
}

/* ------------------------- Jupiter helpers (quotes) --------------------- */
// Helper: pick first route from Jupiter /quote JSON
function pickFirstRoute(json) {
  try {
    const routes = json?.data || json?.routes || (json?.quoteResponse?.routes) || null;
    if (!routes) return null;
    if (Array.isArray(routes) && routes.length) return routes[0];
    if (typeof routes === 'object') {
      const keys = Object.keys(routes);
      if (keys.length) return routes[keys[0]];
    }
    return null;
  } catch { return null; }
}

// Build query param flags to restrict dexes for Jupiter
function applyDexFlags(qs, dexesFilter) {
  try {
    if (!dexesFilter) return;
    const arr = Array.isArray(dexesFilter) ? dexesFilter : [dexesFilter];
    if (!arr.length) return;
    const dexParam = arr.join(',');
    qs.set('onlyDirectRoutes', 'true');
    qs.set('dexes', dexParam);
  } catch { }
}

/* ------------------------- Compatibility Helpers -------------------------- */
function restrictDexesForMint(mint) {
  try {
    if (typeof globalThis.restrictDexesForMint === 'function') {
      return globalThis.restrictDexesForMint(mint);
    }
  } catch { }
  const via = (wsDexHint(mint) || '').toLowerCase();
  if (via.includes('pump')) return ['Pump'];
  if (via.includes('meteora')) return ['Meteora', 'Meteora DLMM'];
  if (via.includes('raydium')) return ['Raydium'];
  if (via.includes('orca')) return ['Orca'];
  return undefined;
}

/* small fallback scoring if aiScore missing */
async function fallbackScoreFromDex(mint) {
  try {
    const { approxSol } = await getLpApproxSol(mint);
    const s = Math.min(0.99, Math.max(0.01, Math.log10(1 + approxSol) / 3));
    return s;
  } catch { return 0.01; }
}

// ──────────────────────────────────────────────────────────────
// FIXED & PATCHED: jupQuoteBuyBaseUnits - Jupiter PRO REST compliance + unified headers
// ──────────────────────────────────────────────────────────────
async function jupQuoteBuyBaseUnits(mint, lamports, dexesFilter) {
  try {
    if (!mint || !lamports) return null;

    const inputMint = WSOL;
    let outputMint = mint;
    const amount = Math.max(1, Math.round(lamports)).toString();

    // --- JUP GUARD START ---
    if (inputMint === outputMint) {
      console.warn(`[JUP-DEFENSIVE] inputMint === outputMint (${inputMint}); forcing output -> USDC`);
      outputMint = USDC;
    }
    // --- JUP GUARD END ---

    // --- Unified Jupiter quote package ---
    const pkg = buildFullQuotePackage({
      inputMint,
      outputMint,
      amount,
      slippageBps: Number(process.env.SLIPPAGE_BPS ?? 2500),
      dexes: dexesFilter
    });

    console.log(`[JUP-DEBUG] jupQuoteBuyBaseUnits → ${pkg.url}`);

    const res = await fetch(pkg.url, {
      method: "GET",
      headers: pkg.headers
    });

    if (!res.ok) {
      LS("TRACE", `jupQuoteBuyBaseUnits error: HTTP ${res.status}`);
      return null;
    }

    const json = await res.json();
    const route =
      json?.data?.[0] ||
      json?.routes?.[0] ||
      json;

    return route
      ? Number(route.outAmount ?? route.out_amount ?? 0)
      : null;

  } catch (e) {
    LS("TRACE", `jupQuoteBuyBaseUnits error: ${String(e.message || e)}`);
    return null;
  }
}

// ──────────────────────────────────────────────────────────────
// FIXED & PATCHED: jupQuoteSellLamports - Jupiter PRO REST compliance + unified headers
// ──────────────────────────────────────────────────────────────
async function jupQuoteSellLamports(mint, amountOutBaseUnits, dexesFilter) {
  try {
    if (!mint || !amountOutBaseUnits) return null;

    let inputMint = mint;
    let outputMint = WSOL;
    const amount = Math.max(1, Math.round(amountOutBaseUnits)).toString();

    // --- JUP GUARD START ---
    if (inputMint === outputMint) {
      console.warn(`[JUP-DEFENSIVE] inputMint === outputMint (${inputMint}); forcing output -> USDC`);
      outputMint = USDC;
    }
    // --- JUP GUARD END ---

    // --- Unified Jupiter quote package ---
    const pkg = buildFullQuotePackage({
      inputMint,
      outputMint,
      amount,
      slippageBps: Number(process.env.SELL_SLIPPAGE_BPS ?? process.env.SLIPPAGE_BPS ?? 2500),
      dexes: dexesFilter
    });

    console.log(`[JUP-DEBUG] jupQuoteSellLamports → ${pkg.url}`);

    const res = await fetch(pkg.url, {
      method: "GET",
      headers: pkg.headers
    });

    if (!res.ok) {
      LS("TRACE", `jupQuoteSellLamports error: HTTP ${res.status}`);
      return null;
    }

    const json = await res.json();
    const route =
      json?.data?.[0] ||
      json?.routes?.[0] ||
      json;

    if (!route) {
      LS("TRACE", `jupQuoteSellLamports: no route found for ${mint}`);
      return null;
    }

    return Number(route.outAmount ?? route.out_amount ?? 0);

  } catch (e) {
    LS("TRACE", `jupQuoteSellLamports error: ${String(e.message || e)}`);
    return null;
  }
}

// ──────────────────────────────────────────────────────────────
// HANDLE MINT MAIN LOGIC (Patched with Adaptive Edge Gate + AI Gate Integration)
// ──────────────────────────────────────────────────────────────
export async function handleMint(inputMint) {
  try {
    _dbg(`ENTER handleMint → ${String(inputMint)}`);
    console.log(`[handleMint] ENTER ${String(inputMint)}`);

    let mint = normalizeMint(String(inputMint || ""));
    mint = resolvePumpMint(mint);       // ✅ NEW
    mint = normalizeMint(mint);         // ensure normalized after strip
    if (!mint) {
      addAttempt("SKIP", mint, { reason: "INVALID_MINT" });
      await recordAttempt({ mint: String(inputMint), type: "skipped", reason: "INVALID_MINT" });
      L("SKIP", "Invalid mint");
      return;
    }
    if (seenRecently(mint)) {
      L("SKIP", "Seen recently");
      return;
    }

    L("TRACE", `handleMint start | mint=${mint}`);

    const { approxSol, symbol } = await getLpApproxSol(mint);
    L("TRACE", `LP probe | mint=${mint} approxSol=${approxSol} symbol=${symbol || "N/A"}`);

    if (symbol && SYMBOL_BLOCKLIST.includes(symbol) && !FORCE_ALLOW_BLOCKED_SYMBOLS) {
      addAttempt("SKIP", mint, { reason: `BLOCKED_SYMBOL_${symbol}` });
      await recordAttempt({ mint, type: "skipped", reason: `BLOCKED_SYMBOL_${symbol}` });
      L("SKIP", `Symbol ${symbol} blocked`);
      return;
    }

    // === MomentumGate ===
    try {
      const mom = await checkMomentum(mint);
      L("TRACE", `MomentumGate result | mint=${mint} pass=${mom?.pass} soft=${mom?.soft} why=${mom?.why || "n/a"}`);
      if (!mom.pass && !mom.soft) {
        const reason = `MOMENTUM_FAIL_${mom.why || "generic"}`;
        addAttempt("SKIP", mint, { reason });
        await recordAttempt({ mint, type: "skipped", reason });
        L("SKIP", `Momentum fail: ${reason}`);
        notify(`⛔ <b>MomentumGate</b> fail<br>${bold("Mint")}: ${code(mint)}<br>Why: ${esc(mom.why || "n/a")}`);
        return;
      }
      if (mom.soft) L("INFO", `⚠️ [MomentumGate:soft-pass] ${mom.why || "below threshold"}`);
    } catch (e) {
      L("INFO", `Momentum error: ${String(e.message || e)}`);
    }

    // === MintGate ===
    try {
      const gate = await evaluateMintGateFromDex(mint, { lpBest: approxSol });
      L("TRACE", `MintGate result | mint=${mint} score=${gate?.score} threshold=${gate?.threshold} ok=${gate?.ok}`);
      const soft = relaxedGateDecision(gate);
      if (!soft.ok) {
        addAttempt("SKIP", mint, { reason: `MINT_GATE_FAIL_${gate.score.toFixed(2)}/${gate.threshold}` });
        await recordAttempt({ mint, type: "skipped", reason: `MINT_GATE_FAIL_${gate.score.toFixed(2)}/${gate.threshold}` });
        L("SKIP", `MintGate fail ${gate.score.toFixed(2)}/${gate.threshold}`);
        return;
      } else if (soft.reason === "soft-pass") {
        L("INFO", `⚠️ [MintGate:soft-pass] ${gate.score.toFixed(2)}/${gate.threshold}`);
      } else {
        L("INFO", `✅ MintGate pass ${gate.score.toFixed(2)}/${gate.threshold}`);
      }
    } catch (e) {
      L("INFO", `MintGate check error: ${String(e.message || e)}`);
    }

    // === AI Gate (merged into bandit.evaluateMint) ===
    try {
      const ai = await evaluateMint({
        mintId: mint,
        expectedProfit: 0,
        visibility: Math.min(1, approxSol / 1),
        labels: {
          isPump: /pump/i.test(wsDexHint(mint)),
          isRaydium: /raydium/i.test(wsDexHint(mint)),
          liquiditySOL: approxSol,
        },
      });

      L('TRACE', `[evaluateMint] result | allow=${ai.allow} score=${ai.score.toFixed(2)} tip=${ai.tipLamports} reason=${ai.reason || 'ok'}`);

      if (!ai.allow) {
        addAttempt('SKIP', mint, { reason: `AI_GATE_${ai.reason || 'DENY'}` });
        await recordAttempt({ mint, type: "skipped", reason: `AI_GATE_${ai.reason || 'DENY'}` });
        L('SKIP', `AI gate denied mint=${mint} reason=${ai.reason || 'generic'}`);
        return;
      } else {
        L('INFO', `🤖 [AI Gate] allow=${ai.allow} score=${ai.score.toFixed(2)} ws=${ai.reason || 'ok'}`);
      }
    } catch (err) {
      L('TRACE', `[evaluateMint] error: ${String(err.message || err)}`);
    }


    // === Remaining logic unchanged / enhanced with traces ===
    const wsRelax = wsRouteReady(mint);
    const features = { mint, lpSol: approxSol, tokenAgeSec: 0, hasRoute: wsRelax, venues: [wsDexHint(mint)] };
    L("TRACE", `features compiled | ${JSON.stringify(features)}`);

    let safetyPass = true;
    try {
      if (aiSafety) {
        const s = aiSafety.safetyCheck?.(features) || (await aiSafety(features));
        safetyPass = !!s?.pass;
        L("TRACE", `AI safety check | pass=${safetyPass} raw=${JSON.stringify(s)}`);
      }
    } catch (e) {
      L("TRACE", `AI safety error: ${String(e.message || e)}`);
    }
    if (!safetyPass) {
      addAttempt("SKIP", mint, { reason: "AI_SAFETY_FAIL" });
      await recordAttempt({ mint, type: "skipped", reason: "AI_SAFETY_FAIL" });
      L("SKIP", "AI safety fail");
      return;
    }

    const legacy = await checkTokenSafety(mint);
    L("TRACE", `legacy safety score=${legacy}`);
    if (legacy < 0.5) {
      addAttempt("SKIP", mint, { reason: "LEGACY_SAFETY" });
      await recordAttempt({ mint, type: "skipped", reason: "LEGACY_SAFETY" });
      L("SKIP", "Legacy safety fail");
      return;
    }

    let score = 0;
    try {
      if (aiScore) {
        const s = aiScore.default?.(features) || (await aiScore(features));
        score = Number(s?.score ?? s ?? 0);
        L("TRACE", `aiScore result | score=${score}`);
      } else {
        score = await fallbackScoreFromDex(mint);
        L("TRACE", `fallback score | score=${score}`);
      }
    } catch (e) {
      score = await fallbackScoreFromDex(mint);
      L("TRACE", `score err fallback | score=${score} err=${String(e.message || e)}`);
    }

    // ---- NEW: AI debug bypass toggle ----
    const AI_DEBUG_ALLOW_LOW = String(process.env.AI_DEBUG_ALLOW_LOW_SCORE ?? "false").toLowerCase() === "true";
    if (!AI_DEBUG_ALLOW_LOW && score < MIN_BUY_SCORE) {
      addAttempt("SKIP", mint, { reason: `LOW_SCORE_${score.toFixed(2)}` });
      await recordAttempt({ mint, type: "skipped", reason: `LOW_SCORE_${score.toFixed(2)}` });
      L("SKIP", `Low score ${score.toFixed(2)}`);
      return;
    } else if (AI_DEBUG_ALLOW_LOW) {
      L("INFO", `AI_DEBUG_ALLOW_LOW_SCORE=true → bypassing score check (${score.toFixed(2)})`);
    }

    // === Exitability Gate ===
    if (ENTRY_EXITABILITY_GATE && !wsRelax) {
      const lamports = Math.max(1, Math.round(DEFAULT_BASE_BUY_SOL * 1e9));
      L("TRACE", `Exitability probe | lamports=${lamports}`);
      const est = await jupQuoteBuyBaseUnits(mint, lamports);
      if (est) {
        const chk = await canExit(mint, est, { minAcceptPct: EXITABILITY_MIN_ACCEPT_PCT });
        L("TRACE", `canExit result | ${JSON.stringify(chk)}`);
        if (!chk?.ok) {
          addAttempt("SKIP", mint, { reason: "EXITABILITY_FAIL" });
          await recordAttempt({ mint, type: "skipped", reason: "EXITABILITY_FAIL" });
          L("SKIP", "Exitability fail");
          return;
        }
      } else {
        L("TRACE", `Exitability probe could not get quote, skipping exitability enforcement.`);
      }
    }

    // === Edge probe (cheap sample) ===
    let edgePct = 0;
    try {
      const probeLamports = Math.floor(DEFAULT_BASE_BUY_SOL * 1e9 * 0.05);
      L("TRACE", `Edge probe | probeLamports=${probeLamports}`);
      const out = await jupQuoteBuyBaseUnits(mint, probeLamports);
      if (out) {
        const back = await jupQuoteSellLamports(mint, out);
        if (back) {
          edgePct = ((back - probeLamports) / probeLamports) * 100;
          L("TRACE", `Edge probe result | back=${back} edgePct=${edgePct.toFixed(3)}`);

          const EDGE_MIN_PCT = Number(process.env.EDGE_MIN_PCT ?? -1.0);
          const mintAgeSec = (Date.now() - (globalThis._recentMints?.get?.(mint) || 0)) / 1000;
          let minEdgeAllowed = EDGE_MIN_PCT;

          if (mintAgeSec < 90) minEdgeAllowed = Math.min(minEdgeAllowed, -1.5);
          if (wsRelax) minEdgeAllowed = Math.min(minEdgeAllowed, -2.0);

          if (edgePct < minEdgeAllowed) {
            const reason = `EDGE_LOW_${edgePct.toFixed(2)}% (<${minEdgeAllowed}%)`;
            addAttempt("SKIP", mint, { reason });
            await recordAttempt({ mint, type: "skipped", reason });
            L("SKIP", `[EDGE_SKIP] edge=${edgePct.toFixed(2)}% below min=${minEdgeAllowed}%`);
            return;
          }

          L("INFO", `[EDGE_PROBE_OK] edge=${edgePct.toFixed(2)}% minAllowed=${minEdgeAllowed}%`);
        } else {
          L("TRACE", "Edge probe sell quote failed");
        }
      } else {
        L("TRACE", "Edge probe buy quote failed");
      }
    } catch (e) {
      L("TRACE", `Edge probe error: ${String(e)}`);
    }

    // === Bandit + Buy ===
    let spendSol = DEFAULT_BASE_BUY_SOL,
      banditRationale = "default";
    try {
      if (bandit && typeof bandit.allocate === "function") {
        const b = await bandit.allocate({
          mint,
          score,
          maxPerMintSol: BANDIT_MAX_PER_MINT_SOL,
          globalCapSol: BANDIT_GLOBAL_CAP_SOL,
          exploreRate: EXPLORE_RATE,
        });
        if (b?.spendSol) {
          spendSol = Math.min(BANDIT_MAX_PER_MINT_SOL, b.spendSol);
          banditRationale = b.rationale || "bandit";
        }
        L("TRACE", `Bandit allocate result | spendSol=${spendSol} rationale=${banditRationale}`);
      } else {
        spendSol = Math.min(
          BANDIT_MAX_PER_MINT_SOL,
          DEFAULT_BASE_BUY_SOL * Math.max(0.5, Math.min(1, score))
        );
        L("TRACE", `Bandit fallback allocation | spendSol=${spendSol}`);
      }
    } catch (e) {
      L("BANDIT", `Error allocating: ${e.message || e}`);
    }

    const banditLabel = /soft_pass/.test(banditRationale)
      ? "⚠️ Soft-pass Buy"
      : /explore/.test(banditRationale)
        ? "🔍 Explore Buy"
        : /ws/.test(banditRationale)
          ? "🚀 WS Boost Buy"
          : "✅ Standard Buy";
    L("BANDIT", `${banditLabel} | rationale=${banditRationale} | spend=${spendSol.toFixed(4)} SOL | score=${score.toFixed(3)}`);

// --- Adaptive Impact Sizing (P2 / A / I1) ---
let lamports = Math.max(1, Math.round(spendSol * 1e9));
let loops = 0;

while (loops < 4) { // 4 iterations max
  loops++;

  const out = await jupQuoteBuyBaseUnits(mint, lamports);
  if (!out) {
    L("TRACE", `[IMPACT] no quote available for lamports=${lamports}, break`);
    break;
  }

  const back = await jupQuoteSellLamports(mint, out);
  if (!back) {
    L("TRACE", `[IMPACT] no sell route for lamports=${lamports}, break`);
    break;
  }

  const impactPct = ((lamports - back) / lamports) * 100;
  L("TRACE", `[IMPACT] lamports=${lamports} back=${back} impact=${impactPct.toFixed(2)}%`);

  const IMPACT_LIMIT = Number(process.env.IMPACT_LIMIT_PCT ?? 8); // Default max 8% price impact

  // If impact is acceptable → stop adjusting
  if (impactPct <= IMPACT_LIMIT) break;

  // Otherwise, reduce position size dynamically
  lamports = Math.max(1, Math.floor(lamports * 0.65)); // reduce by 35%
  L("TRACE", `[IMPACT] reducing lamports → ${lamports}`);

  await new Promise(r => setTimeout(r, 50));
}

L("BUY_ATTEMPT", `🟢 BUY ${mint} (${(lamports / 1e9).toFixed(4)} SOL) attempt starting`);

_dbg(`About to call autoBuyToken for ${mint} (${lamports} lamports)`);
console.log(`[handleMint] About to call autoBuyToken for ${mint}`);

const res = await autoBuyToken(mint, { amountLamports: lamports });

    L("TRACE", `autoBuyToken result | ${JSON.stringify({ ok: !!res?.txid, reason: res?.reason })}`);

    if (res?.txid) {
      const via = res.via || "Jupiter";
      const qtyHint = Number(res.receivedUiTokens ?? 0);
      addAttempt("BUY", mint, { via, txid: res.txid, score, edgePct, amountSol: lamports / 1e9 });
      await recordBuy({
        mint,
        buySol: lamports / 1e9,
        qtyTokens: qtyHint,
        txid: res.txid,
        venue: via,
        score,
        edgePct,
      });
      L("BUY", `✅ Bought ${mint} via ${via} | TX: ${res.txid}`);

      const viaSafe = String(via || "unknown");
      const qty = Number.isFinite(qtyHint) && qtyHint > 0 ? ` | qty=${qtyHint}` : "";
      const txUrl = `https://solscan.io/tx/${res.txid}`;
      notify(
        `${banditLabel}<br>${bold("Mint")}: ${code(
          mint
        )}<br>Score: ${esc(score.toFixed(2))} | Edge≈${esc(
          edgePct.toFixed(2)
        )}%${qty}<br>Via: ${bold(viaSafe)} | ${esc(
          banditRationale
        )}<br>Spend: ${esc(spendSol.toFixed(4))} SOL<br>${link(txUrl, res.txid)}`
      );
      await recordAttempt({
        mint,
        type: "bought",
        reason: `Buy via ${via}`,
        score,
        txid: res.txid,
        buyAmountSol: lamports / 1e9,
        edgePct,
      });
      return;
    }

    const reason = res?.reason || "BUY_FAIL";
    L("TRACE", `buy failed reason=${reason}`);
    if (/NOT_TRADABLE/i.test(reason)) reportNotTradable(mint, COOLDOWN_NOT_TRADABLE_MS);
    else if (/NO_ROUTE/i.test(reason)) reportNoRoute(mint, COOLDOWN_NO_ROUTE_MS);

    await recordAttempt({ mint, type: "failed", reason });
    addAttempt("FAIL", mint, { reason });
    L("FAIL", `Buy attempt failed for ${mint} reason=${reason}`);
  } catch (e) {
    const msg = String(e?.message || e);
    _dbg(`ERROR handleMint → ${String(e?.message || e)}`);
    L("ERROR", `❌ handleMint exception: ${msg}`);
    addAttempt("ERROR", String(inputMint), { reason: msg });
    await recordAttempt({ mint: String(inputMint), type: "error", reason: msg });
  }
}

export default handleMint;

/* ----------------------- Utility: quick status export ------------------ */
export async function handleMintStatus(mint) {
  const m = normalizeMint(String(mint || ''));
  if (!m) return { ok: false, reason: 'invalid' };
  const lp = await getLpApproxSol(m);
  const mg = await evaluateMintGateFromDex(m, { lpBest: lp.approxSol }).catch(() => null);
  const mom = await checkMomentum(m).catch(() => null);
  const score = aiScore ? (await aiScore({ mint, lpSol: lp.approxSol, hasRoute: wsRouteReady(m) })).score : await fallbackScoreFromDex(m);
  return { ok: true, mint: m, lp, gate: mg, momentum: mom, score };
}

/* ----------------------- routeIsReady (added for doctor audit + 2025-11-03 guard) ----------------------- */
export async function routeIsReady(mint, lamports = 1e9, dexesFilter) {
  if (String(process.env.NO_JUPITER ?? 'false').toLowerCase() === 'true') return true;
  try {
    // ✅ Define base mints
    const inputMint = WSOL;
    let outputMint = mint;

    // ✅ Defensive guard (prevents WSOL→WSOL or self-quotes)
    if (inputMint === outputMint) {
      console.warn(`[JUP-DEFENSIVE] inputMint === outputMint (${inputMint}); forcing output -> USDC`);
      outputMint = USDC;
    }

    // ✅ Build Jupiter /quote params
    const qs = new URLSearchParams({
      inputMint,
      outputMint,
      amount: String(Math.max(1, Math.round(lamports))),
      slippageBps: String(process.env.SLIPPAGE_BPS ?? 2500),
      asLegacyTransaction: 'false',
      maxAccounts: String(process.env.JUP_MAX_ACCOUNTS ?? 64),
    });

    if (dexesFilter) applyDexFlags(qs, dexesFilter);

    const { url, headers } = buildFullQuotePackage({
      inputMint,
      outputMint,
      amount: String(Math.max(1, Math.round(lamports))),
      slippageBps: Number(process.env.SLIPPAGE_BPS ?? 2500)
    });


    // ✅ Debug log for tracing Jupiter activity
    console.log(`[JUP-DEBUG] routeIsReady → ${url}`);

    // ✅ Perform Jupiter call
    const res = await withJupQuotaForMint(
      mint,
      () =>
        jFetch(url, {
          timeoutMs: Number(process.env.JUP_QUOTE_TIMEOUT_MS ?? 800),
          retries: 0,
          on429: jup429Hook,
          headers,
          domain: 'JUPITER',
          tag: 'ROUTE_CHECK',
        })
    );

    if (!res.ok) return false;

    const json = await res.json();
    const route = pickFirstRoute(json);
    return !!route;
  } catch (e) {
    L('TRACE', `routeIsReady error: ${String(e.message || e)}`);
    return false;
  }
}

/* ----------------------- Adaptive Buy Controller ----------------------- */
const ADAPTIVE_ENABLED = String(process.env.ADAPTIVE_BUY_ENABLED ?? 'true') === 'true';
const ADAPTIVE_MAX_INFLIGHT = Number(process.env.ADAPTIVE_BUY_MAX_INFLIGHT ?? 8);
const ADAPTIVE_BUDGET_SOL = Number(process.env.ADAPTIVE_BUY_BUDGET_SOL ?? 1.0);
const ADAPTIVE_RECOVERY_MS = Number(process.env.ADAPTIVE_BUY_RECOVERY_MS ?? 5000);

if (ADAPTIVE_ENABLED) {
  globalThis._adaptiveBuyState = globalThis._adaptiveBuyState || {
    inflight: 0,
    cap: ADAPTIVE_MAX_INFLIGHT,
    budgetSol: ADAPTIVE_BUDGET_SOL,
    pressure: 0,
    lastTick: Date.now(),
  };

  setInterval(() => {
    const st = globalThis._adaptiveBuyState;
    const now = Date.now();
    const delta = now - st.lastTick;
    st.lastTick = now;

    const rec = (delta / ADAPTIVE_RECOVERY_MS) * 0.5;
    st.budgetSol = Math.min(ADAPTIVE_BUDGET_SOL, st.budgetSol + rec);
    st.pressure = st.inflight / Math.max(1, st.cap);

    if (st.pressure < 0.25 && st.budgetSol >= ADAPTIVE_BUDGET_SOL * 0.8) {
      st.cap = Math.min(ADAPTIVE_MAX_INFLIGHT, st.cap + 1);
    } else if (st.pressure > 0.8) {
      st.cap = Math.max(2, st.cap - 1);
    }

    if (now % 60000 < 1000) {
      L('INFO', `[BUDGET] inflight=${st.inflight} cap=${st.cap} budget=${st.budgetSol.toFixed(3)} pressure=${st.pressure.toFixed(2)}`);
    }
  }, 1000);

  // --- Acquire real autoBuyToken safely ---
  let oldBuy = globalThis.autoBuyToken;
  if (!oldBuy) {
    try {
      const _mod = await import('../utils/autoBuyREST.mjs');
      const _realBuy = _mod?.autoBuyToken ?? _mod?.default ?? null;
      if (typeof _realBuy === 'function') {
        oldBuy = _realBuy;
        L('INFO', '[ADAPTIVE] Using fallback autoBuyToken from autoBuyREST.mjs');
      } else {
        L('WARN', '[ADAPTIVE] fallback autoBuyToken not found or not a function');
      }
    } catch (err) {
      L('ERROR', `[ADAPTIVE] failed to import autoBuyREST fallback: ${String(err?.message || err)}`);
    }
  }

  // --- Only wrap if we actually have a callable buy function ---
  if (typeof oldBuy !== 'function') {
    L('ERROR', '[ADAPTIVE] no callable autoBuyToken available; adaptive wrapper will NOT be installed');
  } else {

    globalThis.autoBuyToken = async function wrappedAutoBuy(mint, opts) {
      const st = globalThis._adaptiveBuyState;
      if (st.inflight >= st.cap || st.budgetSol < 0.01) {
        L('SKIP', `[BUDGET] inflight=${st.inflight}/${st.cap}, budget=${st.budgetSol.toFixed(3)} — skipping buy`);
        addAttempt('SKIP', mint, { reason: 'BUDGET_CAP_EXCEEDED' });
        await recordAttempt({ mint, type: 'skipped', reason: 'BUDGET_CAP_EXCEEDED' });
        return { reason: 'BUDGET_CAP_EXCEEDED' };
      }

      st.inflight++;
      st.budgetSol = Math.max(0, st.budgetSol - (opts?.amountLamports ?? 0) / 1e9);

      try {
        return await oldBuy(mint, opts);
      } finally {
        st.inflight = Math.max(0, st.inflight - 1);
      }
    };

    L('INFO', `✅ Adaptive Buy Controller enabled | start inflight=0 cap=${ADAPTIVE_MAX_INFLIGHT} budget=${ADAPTIVE_BUDGET_SOL}`);
  }

} else {
  L('INFO', 'Adaptive Buy Controller disabled by env');
}
