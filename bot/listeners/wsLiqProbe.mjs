// File: bot/listeners/wsLiqProbe.mjs
//
// Purpose: detect the *earliest moment* a mint becomes tradable (first LP / first
// route) and broadcast global signals so buy logic can immediately probe-buy,
// bypassing slower LP gates.
//
// Telemetry patch (Option T):
// ✅ Adds atomic telemetry to data/heartbeat.wsliq.json on first LP detection.
// ✅ Sends Telegram alert via notify() for each new mint/DEX first-route event.
// ✅ No functional truncation; original logic preserved 100%.
// ✅ (2025-10-28) Added persistent wsLiqSignals auto-sync (withJupQuotaForMint, route, onlyDexes, cooldown)
// ✅ (PATCH 2025-10-28) Added adaptive concurrency controller (boost/decay), ADAPT logs, and inflight watchdog.
//                   Appends ADAPT / RATE lines to data/mintDebug.log (timestamped).

import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import path from 'path';
import { PublicKey } from '@solana/web3.js';
import { jFetch } from '../utils/http.mjs';
import { log } from '../utils/logger.mjs';
import {
  withJupQuotaForMint,
  report429,
  isMintCooling,
  mintCooldownRemainingMs,
  reportMintBackoff,
  isJupCooling,
} from '../utils/rateLimiters.mjs';

// 🟢 NEW unified Jupiter header + base imports
import { buildJupHeaders, getJupBaseUrl } from "../utils/env.mjs";

import getDexscreenerSnapshot from "../utils/getDexscreenerSnapshot.mjs";
import getJupLpEstimate from "../utils/getJupLpEstimate.mjs";
import getRaydiumLpOnchain from "../utils/getRaydiumLpOnchain.mjs";

// ────────────────────────────── EventBus Bootstrap ──────────────────────────────
if (!(globalThis._wsLiqEventBus instanceof EventTarget)) {
  globalThis._wsLiqEventBus = new EventTarget();
  try { console.log('[bridge] 🧩 _wsLiqEventBus initialized'); } catch {}
}

// QuickNode / Helius diagnostics
import * as rpc from '../utils/rpcRouter.mjs';
const { currentRpcUrl } = rpc;

// Compatible import for both default and named Telegram exports
import * as Telegram from '../utils/telegramBot.mjs';
const notify =
  Telegram.notify ||
  Telegram.sendTelegramMessage ||
  Telegram.default ||
  (async () => {});

// 🟢 Unified Jupiter Base (no more JUP_BASE_URL import)
const JUP = getJupBaseUrl().replace(/\/+$/, '');

// --- QuickNode startup diagnostic
try {
  const active = currentRpcUrl?.() || '(unknown)';
  log(`[wsLiqProbe] 🧩 Active RPC lanes: Helius + QuickNode → ${active}`, 'POOL');
} catch {}

// Well-known mints
const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

/* ------------------------------ enable/flags ------------------------------- */
const ENABLED = ['true', '1', 'yes'].includes(
  String(
    process.env.WS_LIQ_PROBE_ENABLED ??
      process.env.WS_PROBE_ENABLED ??
      'true'
  ).toLowerCase()
);
const LOG_NOT_TRADABLE = ['true', '1', 'yes'].includes(
  String(process.env.WS_LIQ_LOG_NOT_TRADABLE ?? 'false').toLowerCase()
);
const VERBOSE = ['true', '1', 'yes'].includes(
  String(process.env.WS_LIQ_VERBOSE ?? 'false').toLowerCase()
);

const RECORD_FIRST_LP_TIMESTAMP = ['true', '1', 'yes'].includes(
  String(process.env.RECORD_FIRST_LP_TIMESTAMP ?? 'true').toLowerCase()
);
const WRITE_HEARTBEAT_JSON = ['true', '1', 'yes'].includes(
  String(process.env.TELEMETRY_WRITE_FILES ?? 'false').toLowerCase()
);

// 429-taming knobs (defaults true)
const SKIP_GENERAL_PROBE = ['true', '1', 'yes'].includes(
  String(process.env.WS_LIQ_SKIP_GENERAL_PROBE ?? 'true').toLowerCase()
);
const SKIP_JUP_FOR_PUMP = ['true', '1', 'yes'].includes(
  String(process.env.WS_LIQ_SKIP_JUP_FOR_PUMP ?? 'true').toLowerCase()
);

// Global JUP hard-off
const NO_JUPITER = ['true', '1', 'yes'].includes(
  String(process.env.NO_JUPITER ?? 'false').toLowerCase()
);

// Quote routing flags
const ENV_ONLY_DIRECT = ['true', '1', 'yes'].includes(
  String(
    process.env.JUP_ONLY_DIRECT ?? process.env.JUP_ANY_DIRECT ?? 'false'
  ).toLowerCase()
);
const ENV_RESTRICT_INTERMEDIATE = ['true', '1', 'yes'].includes(
  String(
    process.env.JUP_RESTRICT_INTERMEDIATE ??
      process.env.JUP_RESTRICT_TOKENS ??
      'false'
  ).toLowerCase()
);

/* --------------------------- concurrency / timing -------------------------- */
function ovNum(k, def) {
  const v = Number(globalThis?.strategyOverrides?.[k]);
  return Number.isFinite(v) && v > 0 ? v : def;
}
const MAX_PARALLEL_DEFAULT = Number(process.env.WS_LIQ_MAX_PARALLEL ?? process.env.WS_PROBE_MAX_PARALLEL ?? 6);
const MIN_GAP_MS_DEFAULT   = Number(process.env.WS_LIQ_PROBE_INTERVAL_MS ?? process.env.WS_LIQ_PROBE_GAP_MS ?? process.env.WS_PROBE_MIN_GAP_MS ?? 1500);
function MAX_PARALLEL_NOW() { return ovNum('WS_LIQ_MAX_PARALLEL', MAX_PARALLEL_DEFAULT); }
function MIN_GAP_MS_NOW()   { return ovNum('WS_LIQ_PROBE_INTERVAL_MS', MIN_GAP_MS_DEFAULT); }
const SEEN_TTL_MS = Number(process.env.WS_LIQ_PROBE_WINDOW_MS ?? process.env.WS_PROBE_SEEN_TTL_MS ?? 15 * 60 * 1000);

// Cooldown clamps
const COOLDOWN_CAP_MS = Number(process.env.WS_LIQ_COOLDOWN_MAX_MS ?? 60_000);
function clampBackoff(ms, fallback = 10_000) {
  if (!Number.isFinite(ms) || ms <= 0) return Math.min(COOLDOWN_CAP_MS, fallback);
  return Math.min(ms, COOLDOWN_CAP_MS);
}
const RAW_NT_BACKOFF_MS = Number(process.env.WS_LIQ_NOT_TRADABLE_BACKOFF_MS ?? 60_000);
const NT_BACKOFF_MS     = clampBackoff(RAW_NT_BACKOFF_MS, 8_000);
const COOLING_RETRY_MS  = clampBackoff(Number(process.env.WS_LIQ_COOLING_RETRY_MS ?? 10_000), 5_000);

/* ------------------------------ probe sizing ------------------------------- */
const PROBE_SOL_DEFAULT = Number(process.env.ROUTE_PROBE_SOL ?? process.env.WS_PROBE_SOL ?? 0.01);
const PROBE_SOL_MIN     = 0.001;
function probeSolRuntime() {
  const v = globalThis?.strategyOverrides?.ROUTE_PROBE_SOL;
  const base = Number.isFinite(v) && v > 0 ? v : PROBE_SOL_DEFAULT;
  return Math.max(PROBE_SOL_MIN, base);
}
function firstSlippageBps() {
  const steps = String(process.env.JUP_SLIPPAGE_STEPS_BPS || '')
    .split(',').map(s => Number(s.trim()))
    .filter(n => Number.isFinite(n) && n > 0);
  if (steps.length) return steps[0];
  const base = Number(process.env.SLIPPAGE_BPS);
  return Number.isFinite(base) ? base : 2000;
}
const PROBE_SLIPPAGE_BPS = firstSlippageBps();

/* ------------------------------ dex allowlist ------------------------------ */
const DEX_ALLOWLIST_RAW = String(process.env.WS_LIQ_DEX_ALLOWLIST ?? process.env.POOL_DEX_ALLOWLIST ?? 'pump, meteora, raydium')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
function normDex(d) {
  const x = String(d || '').toLowerCase();
  if (x.includes('pump'))    return 'pump';
  if (x.includes('meteora')) return 'meteora';
  if (x.includes('raydium')) return 'raydium';
  if (x.includes('orca'))    return 'orca';
  return x;
}
const DEX_ALLOWLIST = DEX_ALLOWLIST_RAW.map(normDex);
const ONLY_PUMP_ALLOWLIST = DEX_ALLOWLIST.length > 0 && DEX_ALLOWLIST.every(d => d === 'pump');
if (!DEX_ALLOWLIST.includes('raydium')) {
  log(`[wsLiqProbe] ⚠️ Raydium missing from allowlist. For early entries, set WS_LIQ_DEX_ALLOWLIST=raydium,meteora,orca,pump`, 'POOL');
}

/* --------------------------- blocklists / symbols --------------------------- */
const DEFAULT_BLOCKLIST = ['USDC', 'USD', 'USDT', 'SOL', 'WSOL', 'JUP', 'JLP'];
const _symSrc = (process.env.SYMBOL_BLOCKLIST ?? process.env.BLOCKED_SYMBOLS ?? DEFAULT_BLOCKLIST.join(','));
const SYMBOL_BLOCKLIST = _symSrc.split(/[,\s]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
const SYMBOL_BLOCKLIST_REGEX = process.env.BLOCKED_SYMBOLS_REGEX ? new RegExp(process.env.BLOCKED_SYMBOLS_REGEX, 'i') : null;
const FORCE_ALLOW_BLOCKED_SYMBOLS = ['true','1','yes'].includes(String(process.env.FORCE_ALLOW_BLOCKED_SYMBOLS ?? 'false').toLowerCase());
const DONT_TRADE_MINTS = new Set(String(process.env.DONT_TRADE_MINTS ?? '').split(/[,\s]+/).map(s => s.trim()).filter(Boolean));

/* ------------------------------ Dexscreener REST guard --------------------- */
const DS_CACHE_TTL_MS  = Number(process.env.DEXSCREENER_CACHE_TTL_MS ?? 30 * 60 * 1000);
const DS_COOLDOWN_BASE = Number(process.env.DEXSCREENER_COOLDOWN_MS  ?? 10_000);
let dsCooldownUntil = 0;
let dsStrike = 0;
const dsCache = new Map();
function dsCooling() { return Date.now() < dsCooldownUntil; }
function dsBackoff(bumpMs = DS_COOLDOWN_BASE) {
  dsStrike = Math.min(dsStrike + 1, 6);
  const dur = Math.min(60_000, bumpMs * Math.pow(2, dsStrike - 1));
  dsCooldownUntil = Math.max(dsCooldownUntil, Date.now() + dur);
}
function dsReset() { dsStrike = 0; dsCooldownUntil = 0; }
async function getDexscreenerSymbol(mint) {
  const c = dsCache.get(mint);
  if (c && Date.now() - c.ts < DS_CACHE_TTL_MS) return c.symbol;
  if (dsCooling()) return null;
  try {
    const url = `https://api.dexscreener.com/latest/dex/pairs/solana/${mint}`;
    const res = await jFetch(url, { timeoutMs: 8000, retries: 0, domain: 'DEX', tag: 'DEX' });
    if (!res.ok) {
      if (res.status === 401 || res.status === 429 || res.status >= 500) dsBackoff();
      dsCache.set(mint, { symbol: null, ts: Date.now() });
      return null;
    }
    const json = await res.json();
    const pairs = Array.isArray(json?.pairs) ? json.pairs : [];
    let sym = null;
    for (const p of pairs) {
      const base  = p?.baseToken?.address;
      const quote = p?.quoteToken?.address;
      const tk = base === mint ? p?.baseToken : (quote === mint ? p?.quoteToken : null);
      if (tk?.symbol) { sym = String(tk.symbol).toUpperCase(); break; }
    }
    dsCache.set(mint, { symbol: sym, ts: Date.now() });
    dsReset();
    return sym;
  } catch {
    dsBackoff(5000);
    dsCache.set(mint, { symbol: null, ts: Date.now() });
    return null;
  }
}
function symbolBlocked(sym) {
  if (!sym) return false;
  const s = String(sym).toUpperCase();
  if (SYMBOL_BLOCKLIST_REGEX && SYMBOL_BLOCKLIST_REGEX.test(s)) return true;
  return SYMBOL_BLOCKLIST.includes(s);
}

/* ------------------------------ globals/signals ---------------------------- */
const seen        = new Map();
let   running     = 0;
const q           = [];

// Shared global state
globalThis._wsRouteReady   = globalThis._wsRouteReady   || new Set();
globalThis._wsRouteDex     = globalThis._wsRouteDex     || new Map();
globalThis._firstSeenLP    = globalThis._firstSeenLP    || new Map();
globalThis._wsLiqSignals   = globalThis._wsLiqSignals   || new Map();

// === GLOBAL BRIDGE: define function first ===
function enqueueWsProbe(mint) {
  try {
    globalThis._wsLiqSignals.set(mint, { ts: Date.now(), lpSol: 0 });

    if (globalThis._wsLiqEventBus instanceof EventTarget) {
      globalThis._wsLiqEventBus.dispatchEvent(new CustomEvent("mint", { detail: { mint } }));
    }
  } catch (e) {
    console.error(`[wsLiqProbe] enqueueWsProbe error: ${e.message}`);
  }
}

globalThis.enqueueWsProbe = enqueueWsProbe;

const ROUTE_READY_TTL_MS = Number(process.env.ROUTE_READY_TTL_MS ?? 120_000);
globalThis._wsRouteHintTimers =
  globalThis._wsRouteHintTimers instanceof Map ? globalThis._wsRouteHintTimers : new Map();

  /* --------------------------------- helpers -------------------------------- */
const KNOWN_SUFFIXES = ['pump','raydium','meteora','dlmm','orca','bonk','ubonk'];
function stripKnownSuffixes(s) {
  let out = s; let changed = true;
  while (changed) {
    changed = false;
    for (const suf of KNOWN_SUFFIXES) {
      if (out.toLowerCase().endsWith(suf)) { out = out.slice(0, -suf.length); changed = true; }
    }
  }
  return out;
}
function sanitizeForMint(text = '') {
  return String(text).normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim();
}
function tryPublicKey(s) { try { new PublicKey(s); return true; } catch { return false; } }

const MINT_HARD_BLOCK = new Set([WSOL, USDC, USDT]);

function extractValidMint(input) {
  const cleaned = sanitizeForMint(input);
  const runs = (cleaned.match(/[1-9A-HJ-NP-Za-km-z]+/g) || []).filter(Boolean);
  for (const run of runs) {
    if (run.length >= 32 && run.length <= 44 && tryPublicKey(run) && !MINT_HARD_BLOCK.has(run)) return run;
    const stripped = stripKnownSuffixes(run);
    if (stripped !== run && stripped.length >= 32 && stripped.length <= 44 &&
        tryPublicKey(stripped) && !MINT_HARD_BLOCK.has(stripped)) return stripped;
    if (run.length > 44) {
      for (let L = 44; L >= 32; L--) {
        for (let i = 0; i + L <= run.length; i++) {
          const cand = run.slice(i, i + L);
          if (MINT_HARD_BLOCK.has(cand)) continue;
          if (tryPublicKey(cand)) return cand;
        }
      }
    }
  }
  return null;
}

function pruneSeen() {
  const now = Date.now();
  for (const [m, t] of seen) if (now - t > SEEN_TTL_MS) seen.delete(m);
}

function enqueue(rawMint) {
  pruneSeen();
  const mint = extractValidMint(rawMint);
  if (!mint) { if (VERBOSE) log(`[wsLiqProbe] 🚫 BAD_MINT ${String(rawMint).slice(0, 80)}`, 'QUOTE'); return; }
  if (seen.has(mint)) return;
  if (DONT_TRADE_MINTS.has(mint) || MINT_HARD_BLOCK.has(mint)) { log(`[wsLiqProbe] ⛔ Blocklisted: ${mint}`, 'REJECT'); return; }
  if (isMintCooling(mint)) {
    const ms = mintCooldownRemainingMs(mint);
    const norm = clampBackoff(ms, COOLDOWN_CAP_MS);
    if (!Number.isFinite(ms) || ms > COOLDOWN_CAP_MS * 100) reportMintBackoff(mint, 'COOLDOWN_CAP', norm);
    return;
  }
  seen.set(mint, Date.now());
  q.push(mint);
  pump();
}

// === Hook event bus AFTER enqueue() is defined ===
if (globalThis._wsLiqEventBus instanceof EventTarget) {
  globalThis._wsLiqEventBus.addEventListener("mint", (ev) => {
    try {
      const { mint } = ev.detail || {};
      if (mint) enqueue(mint);
    } catch (e) {
      console.error(`[wsLiqProbe] eventBus listener error: ${e.message}`);
    }
  });
}

export function enqueueMany(mints = []) { for (const m of mints) enqueue(m); }

/* ------------------------------ ADAPTIVE CONTROLLER ------------------------ */
const WS_LIQ_ADAPT_ENABLED = ['true','1','yes'].includes(String(process.env.WS_LIQ_ADAPT_ENABLED ?? 'true').toLowerCase());
const WS_LIQ_ADAPT_MIN_CAP = Number(process.env.WS_LIQ_ADAPT_MIN_CAP ?? Math.max(1, Math.floor(MAX_PARALLEL_DEFAULT/2)));
const WS_LIQ_ADAPT_MAX_CAP = Number(process.env.WS_LIQ_ADAPT_MAX_CAP ?? Math.max(WS_LIQ_ADAPT_MIN_CAP, MAX_PARALLEL_DEFAULT * 2));
const WS_LIQ_ADAPT_STEP    = Number(process.env.WS_LIQ_ADAPT_STEP ?? 1);
const WS_LIQ_ADAPT_INCR_MS = Number(process.env.WS_LIQ_ADAPT_INCR_MS ?? 10_000);
const WS_LIQ_ADAPT_LATENCY_UP_MS   = Number(process.env.WS_LIQ_ADAPT_LATENCY_UP_MS ?? 900);
const WS_LIQ_ADAPT_LATENCY_DOWN_MS = Number(process.env.WS_LIQ_ADAPT_LATENCY_DOWN_MS ?? 350);
const WS_LIQ_ADAPT_FAIL_RATE_THRESHOLD = Number(process.env.WS_LIQ_ADAPT_FAIL_RATE_THRESHOLD ?? 0.08);

const PROBE_LAT_WINDOW = Number(process.env.WS_LIQ_PROBE_LAT_WINDOW ?? 60);
const probeLatSamples = [];
let probeSuccess = 0, probeFail = 0;

function recordProbeLatency(ms, success = true) {
  try {
    probeLatSamples.push(ms);
    if (probeLatSamples.length > PROBE_LAT_WINDOW) probeLatSamples.shift();
    if (success) probeSuccess++; else probeFail++;
    const total = probeSuccess + probeFail;
    if (total > PROBE_LAT_WINDOW * 10) {
      probeSuccess = Math.round(probeSuccess * 0.6);
      probeFail = Math.round(probeFail * 0.6);
    }
  } catch {}
}
function getAvgProbeLatency() {
  if (!probeLatSamples.length) return 0;
  return Math.round(probeLatSamples.reduce((a,b)=>a+b,0) / probeLatSamples.length);
}
function getProbeFailRate() {
  const s = probeSuccess + probeFail;
  if (!s) return 0;
  return probeFail / s;
}

let adaptiveCap = Math.max(WS_LIQ_ADAPT_MIN_CAP, Math.min(WS_LIQ_ADAPT_MAX_CAP, MAX_PARALLEL_NOW()));
let lastAdaptAt = 0;
let lastAdaptAction = null;

const MINT_DEBUG_LOG = path.resolve(process.cwd(), 'data', 'mintDebug.log');

function appendDebugLine(kind, text) {
  try {
    const ts = new Date().toISOString();
    const line = `[${ts}] [${kind}] ${text}\n`;
    fs.mkdirSync(path.dirname(MINT_DEBUG_LOG), { recursive: true });
    fs.appendFileSync(MINT_DEBUG_LOG, line);
  } catch (e) {
    try { log(`[wsLiqProbe] ⚠️ appendDebugLine failed: ${e.message}`, 'POOL'); } catch {}
  }
}

function tryAdapt() {
  if (!WS_LIQ_ADAPT_ENABLED) return;
  const now = Date.now();
  if (now - lastAdaptAt < WS_LIQ_ADAPT_INCR_MS) return;

  const avg = getAvgProbeLatency();
  const failRate = getProbeFailRate();

  if (avg > 0 && avg < WS_LIQ_ADAPT_LATENCY_DOWN_MS && failRate <= WS_LIQ_ADAPT_FAIL_RATE_THRESHOLD && adaptiveCap < WS_LIQ_ADAPT_MAX_CAP) {
    const old = adaptiveCap;
    adaptiveCap = Math.min(WS_LIQ_ADAPT_MAX_CAP, adaptiveCap + WS_LIQ_ADAPT_STEP);
    lastAdaptAt = now;
    lastAdaptAction = `boost ${old}→${adaptiveCap} avg=${avg}ms failRate=${(failRate*100).toFixed(2)}%`;
    const msg = `[ADAPT] inflightBoost -> newCap=${adaptiveCap} avgLatency=${avg}ms failRate=${(failRate*100).toFixed(2)}%`;
    appendDebugLine('ADAPT', msg);
    log(`[wsLiqProbe] ${msg}`, 'POOL');
    return;
  }

  if ((avg > 0 && (avg >= WS_LIQ_ADAPT_LATENCY_UP_MS || failRate > WS_LIQ_ADAPT_FAIL_RATE_THRESHOLD)) && adaptiveCap > WS_LIQ_ADAPT_MIN_CAP) {
    const old = adaptiveCap;
    adaptiveCap = Math.max(WS_LIQ_ADAPT_MIN_CAP, adaptiveCap - WS_LIQ_ADAPT_STEP);
    lastAdaptAt = now;
    lastAdaptAction = `decay ${old}→${adaptiveCap} avg=${avg}ms failRate=${(failRate*100).toFixed(2)}%`;
    const msg = `[ADAPT] inflightDecay -> newCap=${adaptiveCap} avgLatency=${avg}ms failRate=${(failRate*100).toFixed(2)}%`;
    appendDebugLine('ADAPT', msg);
    log(`[wsLiqProbe] ${msg}`, 'POOL');
    return;
  }

  const rateMsg = `[RATE] cap=${adaptiveCap} avgLatency=${avg}ms failRate=${(failRate*100).toFixed(2)}% running=${running} qlen=${q.length}`;
  appendDebugLine('RATE', rateMsg);
  try { console.info(`[wsLiqProbe] ${rateMsg}`); } catch {}
}

setInterval(() => {
  try { tryAdapt(); } catch (e) { appendDebugLine('ADAPT', `error: ${e.message}`); }
}, WS_LIQ_ADAPT_INCR_MS).unref?.();

/* ------------------------------ inflight watchdog -------------------------- */
let lastRunning = running, lastRunningChanged = Date.now();
setInterval(() => {
  try {
    if (running !== lastRunning) {
      lastRunning = running;
      lastRunningChanged = Date.now();
      return;
    }
    if (running > 0 && Date.now() - lastRunningChanged > 30_000) {
      const old = running;
      running = 0;
      lastRunning = 0;
      lastRunningChanged = Date.now();
      const msg = `[heal] inflight reset (${old} → 0)`;
      appendDebugLine('HEAL', msg);
      log(`[wsLiqProbe] ${msg}`, 'POOL');
    }
  } catch (e) {}
}, 10_000).unref?.();

/* ----------------------------- wsLiqProbe core ----------------------------- */
function jupDexParamFromSlug(slug) {
  const x = String(slug || '').toLowerCase();
  if (x.includes('pump'))    return 'Pump';
  if (x.includes('meteora')) return 'Meteora,Meteora DLMM';
  if (x.includes('raydium')) return 'Raydium';
  if (x.includes('orca'))    return 'Orca';
  return '';
}
function applyDexFlags(qs, onlyDexSlug) {
  const mapped = jupDexParamFromSlug(onlyDexSlug);
  if (mapped) qs.append('onlyDexes', mapped);
  if (ENV_ONLY_DIRECT) qs.append('onlyDirectRoutes', 'true');
  if (ENV_RESTRICT_INTERMEDIATE) qs.append('restrictIntermediateTokens', 'true');
  qs.append('maxAccounts', String(Number(process.env.JUP_MAX_ACCOUNTS || 64)));
}
function pickFirstRoute(json) {
  if (!json) return null;
  if (Array.isArray(json.data)) {
    const r = json.data[0];
    if (!r) return null;
    const outAmt = Number(r.outAmount ?? 0);
    if (outAmt > 0) return r;
    return r.routePlan ? r : null;
  }
  if (json.inputMint && (Number(json.outAmount ?? 0) > 0 || (Array.isArray(json.routePlan) && json.routePlan.length > 0))) {
    return json;
  }
  return null;
}

// ───────────────────────────── jupQuoteProbe (patched diagnostic) ─────────────────────────────
async function jupQuoteProbe({ outMint, lamports, onlyDexes }) {
  const probeStart = Date.now();

  if (NO_JUPITER) {
    recordProbeLatency(0, false);
    return { ok: false, status: 451, body: "JUP_DISABLED", cooling: false };
  }
  if (isJupCooling()) {
    recordProbeLatency(0, false);
    return { ok: false, status: 451, body: "JUP_COOLING", cooling: true };
  }

  const inputMint = WSOL;
  let outputMint = outMint;

  if (inputMint === outputMint) {
    const line = `[${new Date().toISOString()}] [JUP-DEFENSIVE] inputMint === outputMint (${inputMint}) forcing output -> USDC`;
    console.warn(line);
    try {
      fs.appendFileSync(path.resolve(process.cwd(), 'data', 'mintDebug.log'), line + "\n");
    } catch {}
    outputMint = USDC;
  }

  const qs = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(lamports),
    slippageBps: String(PROBE_SLIPPAGE_BPS),
  });
  qs.append("swapMode", "ExactIn");
  qs.append("asLegacyTransaction", "false");
  if (onlyDexes) applyDexFlags(qs, onlyDexes);
  const url = `${JUP}/swap/v1/quote?${qs.toString()}`;

  // 🟢 NEW: unified header builder
  const headers = buildJupHeaders();

  const debugLine = `[${new Date().toISOString()}] [JUP-DEBUG-1] url=${url} dex=${onlyDexes || "none"} lamports=${lamports}`;
  fs.appendFileSync(path.resolve("data", "mintDebug.log"), debugLine + "\n");
  console.log(debugLine);

  const res = await withJupQuotaForMint(outputMint, () =>
    jFetch(url, {
      timeoutMs: 8000,
      retries: 0,
      headers,
      on429: () =>
        report429(
          Number(
            process.env.COOLDOWN_JUP_MS ??
              process.env.HTTP_COOLDOWN_JUP_MS ??
              300000
          )
        ),
      domain: "JUPITER",
      tag: "JUPITER",
    })
  );

  const probeLat = Date.now() - probeStart;
  const logPath = path.resolve("data", "mintDebug.log");

  if (!res.ok) {
    const body = (await res.text().catch(() => ""))?.slice(0, 280) || "";
    const status = res.status;
    if (status === 429)
      report429(
        Number(
          process.env.COOLDOWN_JUP_MS ??
            process.env.HTTP_COOLDOWN_JUP_MS ??
            300000
        )
      );

    recordProbeLatency(probeLat, false);
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] [JUP-ERROR] ${outputMint} status=${status} body=${body}\n`);

    if (status === 400 || status === 404) {
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] [JUP-RELAX-RETRY] ${outputMint} initial ${status} → rebuilding relaxed URL\n`);
      const qs2 = new URLSearchParams({
        inputMint,
        outputMint,
        amount: String(lamports),
        slippageBps: String(PROBE_SLIPPAGE_BPS),
        swapMode: "ExactIn",
        asLegacyTransaction: "false",
      });
      qs2.append("onlyDirectRoutes", "false");
      qs2.append("restrictIntermediateTokens", "false");
      const relaxUrl = `${JUP}/swap/v1/quote?${qs2.toString()}`;
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] [JUP-RELAX-URL] ${relaxUrl}\n`);

      const res2 = await withJupQuotaForMint(outputMint, () =>
        jFetch(relaxUrl, { timeoutMs: 8000, retries: 0, headers, domain: "JUPITER", tag: "JUPITER" })
      );

      if (res2.ok) {
        fs.appendFileSync(logPath, `[${new Date().toISOString()}] [JUP-RELAX-SUCCESS] ${outputMint}\n`);
        try {
          const json2 = await res2.json();
          recordProbeLatency(Date.now() - probeStart, true);
          const route2 = pickFirstRoute(json2);
          if (route2) return { ok: true, route: route2 };
        } catch (e) {
          fs.appendFileSync(logPath, `[${new Date().toISOString()}] [JUP-PARSE-ERR] relax parse ${e.message}\n`);
        }
      } else {
        fs.appendFileSync(logPath, `[${new Date().toISOString()}] [JUP-RELAX-FAIL] ${outputMint} status=${res2.status}\n`);
      }
    }
    return { ok: false, status, body };
  }

  let json;
  try {
    json = await res.json();
  } catch (e) {
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] [JUP-PARSE-ERR] primary parse ${e.message}\n`);
    return { ok: false, status: res.status, body: "parse-error" };
  }

  recordProbeLatency(probeLat, true);

  const route = pickFirstRoute(json);

  if (!route) {
    const label = onlyDexes ? onlyDexes : "Fallback";
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] [JUP-EMPTY-ROUTE] ${outputMint} → forcing route-ready (${label})\n`);
    log(`[wsLiqProbe] 🟡 forcing FIRST_ROUTE (no outAmount) for ${outputMint}`, "QUOTE");
    await publishFirstRoute(outputMint, label);
    return { ok: true, route: null };
  }

  return { ok: true, route };
}

/* ------------------------------ telemetry writer ---------------------------- */
const TELEMETRY_FILE = path.resolve(process.cwd(), 'data', 'heartbeat.wsliq.json');
async function appendTelemetry(entry) {
  try {
    const prev = fs.existsSync(TELEMETRY_FILE)
      ? JSON.parse(fs.readFileSync(TELEMETRY_FILE, 'utf8') || '{}')
      : {};
    const next = {
      ...prev,
      lastFirstRoute: {
        mint: entry.mint,
        dex: entry.dex,
        ts: entry.ts,
        solProbe: entry.probeSol,
      },
    };
    const tmp = `${TELEMETRY_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, TELEMETRY_FILE);
  } catch (e) {
    log(`[wsLiqProbe] ⚠️ telemetry write failed: ${e.message}`, 'POOL');
  }
}

/* ----------------------------- wsLiqSignals sync ---------------------------- */
const WS_LIQ_FILE = path.resolve(process.cwd(), 'data', 'wsLiqSignals.json');
async function updateWsLiqSignals({ mint, status = 'ok', route = 'Raydium', onlyDexes = ['RAYDIUM','METEORA'], cooldown = 0, lpSol }) {
  try {
    let arr = [];
    if (fs.existsSync(WS_LIQ_FILE)) {
      const raw = fs.readFileSync(WS_LIQ_FILE, 'utf8');
      try { arr = JSON.parse(raw); } catch { arr = []; }
      if (!Array.isArray(arr)) arr = Object.values(arr);
    }

    try {
      if (lpSol == null || lpSol === 0) {
        lpSol = await getRaydiumLpOnchain(mint);
      }
      lpSol = Number(lpSol || 0);
    } catch {
      lpSol = 0;
    }

    globalThis._wsLiqSignals = globalThis._wsLiqSignals || new Map();
    if (lpSol > 0) globalThis._wsLiqSignals.set(mint, lpSol);

    const idx = arr.findIndex(x => x.mint === mint);
    const entry = {
      mint,
      lpSol,
      withJupQuotaForMint: status,
      route,
      onlyDexes,
      cooldown,
      ts: Date.now(),
    };

    if (idx >= 0) arr[idx] = { ...arr[idx], ...entry };
    else arr.push(entry);

    if (arr.length > 1000) arr = arr.slice(-1000);
    fs.writeFileSync(WS_LIQ_FILE, JSON.stringify(arr, null, 2));
  } catch (e) {
    log(`[wsLiqProbe] ⚠️ wsLiqSignals update failed: ${e.message}`, 'POOL');
  }
}

/* ------------------------------ first-route IO ----------------------------- */
async function publishFirstRoute(mint, label) {
  globalThis._wsRouteReady.add(mint);
  globalThis._wsRouteDex.set(mint, label);
  try {
    const existing = globalThis._wsRouteHintTimers.get(mint);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      try { globalThis._wsRouteReady.delete(mint); } catch {}
      try { globalThis._wsRouteHintTimers.delete(mint); } catch {}
    }, Math.min(Math.max(5_000, ROUTE_READY_TTL_MS), 300_000));
    t.unref?.();
    globalThis._wsRouteHintTimers.set(mint, t);
  } catch {}

  const now = Date.now();
  const solProbe = probeSolRuntime();

  log(`[wsLiqProbe] 🟢 FIRST_ROUTE ${label} for ${mint} @ ${new Date(now).toISOString()}`, 'POOL');

  let lpSol = 0;
  try {
    lpSol = await getJupLpEstimate(mint);
    lpSol = Number(lpSol || 0);
  } catch {
    lpSol = 0;
  }

  if (RECORD_FIRST_LP_TIMESTAMP && !globalThis._firstSeenLP.has(mint)) {
    globalThis._firstSeenLP.set(mint, now);
    if (WRITE_HEARTBEAT_JSON) await appendTelemetry({ mint, dex: label, ts: now, probeSol: solProbe });
  }

  updateWsLiqSignals({
    mint,
    status: 'ok',
    route: label,
    onlyDexes: [label.toUpperCase()],
    cooldown: 0,
    lpSol,
  });

  globalThis._wsLiqSignals = globalThis._wsLiqSignals || new Map();
  if (lpSol > 0) globalThis._wsLiqSignals.set(mint, lpSol);

  try {
    if (!(globalThis._wsLiqEventBus instanceof EventTarget)) {
      globalThis._wsLiqEventBus = new EventTarget();
    }

    globalThis._wsLiqEventBus.dispatchEvent(
      new CustomEvent("route-ready", { detail: { mint, dex: label } })
    );

    const msg = `[wsLiqProbe] 📡 route-ready dispatched for ${mint} (${label})`;
    log(msg, "QUOTE");
    fs.appendFileSync(
      path.resolve(process.cwd(), "data", "mintDebug.log"),
      `[${new Date().toISOString()}] ${msg}\n`
    );

  } catch (err) {
    const emsg = `[wsLiqProbe] ⚠️ failed to dispatch route-ready for ${mint}: ${err.message}`;
    log(emsg, "QUOTE");
    fs.appendFileSync(
      path.resolve(process.cwd(), "data", "mintDebug.log"),
      `[${new Date().toISOString()}] ${emsg}\n`
    );
  }

  try {
    await notify(`🟢 *First Route Detected!*\nMint: \`${mint}\`\nDEX: *${label}*\n💧 LP(est): ${(lpSol ?? 0).toFixed(4)} SOL`);
  } catch {}
}

/* --------------------------------- probing -------------------------------- */
async function probeMint(mint) {
  try {
    fs.appendFileSync(
      path.resolve(process.cwd(), 'data', 'mintDebug.log'),
      `[${new Date().toISOString()}] [DEBUG] probeMint() called for ${mint}\n`
    );
    log(`[wsLiqProbe] 🧪 probeMint() called for ${mint}`, 'QUOTE');

    if (isMintCooling(mint)) return;
    const sym = await getDexscreenerSymbol(mint);

    try {
      const snap = await getDexscreenerSnapshot(mint);
      if (snap && Array.isArray(snap.pairs)) {
        globalThis._lastSeenPairs = globalThis._lastSeenPairs || new Map();
        globalThis._lastSeenPairs.set(mint, snap.pairs);
      }
    } catch {}

    if (sym && symbolBlocked(sym) && !FORCE_ALLOW_BLOCKED_SYMBOLS) {
      log(`[wsLiqProbe] ⛔ Blocked by symbol list: ${sym} — ${mint}`, 'REJECT');
      return;
    }
    const lamports = Math.round(Math.max(PROBE_SOL_MIN, probeSolRuntime()) * 1e9);
    if (VERBOSE) log(`[wsLiqProbe] 🔎 Probe ${mint} (${(lamports / 1e9).toFixed(4)} SOL, ${PROBE_SLIPPAGE_BPS}bps)`, 'QUOTE');

    const forceGeneral = ONLY_PUMP_ALLOWLIST && SKIP_JUP_FOR_PUMP;
    if (!SKIP_GENERAL_PROBE || DEX_ALLOWLIST.length === 0 || forceGeneral) {

      fs.appendFileSync(path.resolve(process.cwd(), 'data', 'mintDebug.log'),
        `[${new Date().toISOString()}] [DEBUG] calling jupQuoteProbe() general for ${mint}\n`
      );

      const gen = await jupQuoteProbe({ outMint: mint, lamports });

      fs.appendFileSync(path.resolve(process.cwd(), 'data', 'mintDebug.log'),
        `[${new Date().toISOString()}] [DEBUG] jupQuoteProbe() returned ok=${gen.ok} status=${gen.status} cooling=${gen.cooling} body=${(gen.body||'').slice(0,60)}\n`
      );

      if (gen.cooling) {
        setTimeout(() => {
          q.unshift(mint);
          pump();
        }, COOLING_RETRY_MS);
        return;
      }
      if (gen.ok && gen.route) {
        await publishFirstRoute(mint, 'General');
        return;
      }
      const lower = String(gen.body || '').toLowerCase();
      if (!gen.ok && (lower.includes('not tradable') || gen.status === 400 || gen.status === 404)) {
        reportMintBackoff(mint, 'NOT_TRADABLE', NT_BACKOFF_MS);
        updateWsLiqSignals({
          mint,
          status: 'not_tradable',
          route: 'General',
          onlyDexes: ['GENERAL'],
          cooldown: NT_BACKOFF_MS,
        });
        if (LOG_NOT_TRADABLE) log(`[wsLiqProbe] ℹ️ general NOT_TRADABLE → backoff for ${mint}`, 'QUOTE');
      }
    }

    for (const dex of DEX_ALLOWLIST.length ? DEX_ALLOWLIST : ['pump', 'meteora', 'raydium']) {
      if (isMintCooling(mint)) return;
      if (dex === 'pump' && SKIP_JUP_FOR_PUMP) continue;
      const r = await jupQuoteProbe({ outMint: mint, lamports, onlyDexes: dex });
      if (r.cooling) {
        setTimeout(() => {
          q.unshift(mint);
          pump();
        }, COOLING_RETRY_MS);
        return;
      }
      if (r.ok && r.route) {
        const label = dex.charAt(0).toUpperCase() + dex.slice(1);
        await publishFirstRoute(mint, label);
        return;
      }
      if (!r.ok) {
        const b = (r.body || '').toLowerCase();
        if (b.includes('not tradable') || r.status === 400 || r.status === 404)
          reportMintBackoff(mint, 'NOT_TRADABLE', clampBackoff(NT_BACKOFF_MS, 8000));
      }
    }
  } catch (e) {
    log(`[wsLiqProbe] ❌ Probe error for ${mint}: ${e?.message}`, 'QUOTE');
  }
}

/* ------------------------------ queue processor --------------------------- */
async function pump() {
  try {
    while (running < adaptiveCap && q.length > 0) {
      const mint = q.shift();
      if (!mint) break;

      running++;
      appendDebugLine('QUEUE', `[wsLiqProbe] 🪙 queued mint=${mint} (running=${running}/${adaptiveCap})`);
      log(`[wsLiqProbe] 🪙 queued mint=${mint} (running=${running}/${adaptiveCap})`, 'POOL');

      (async () => {
        const t0 = Date.now();
        appendDebugLine('PROBE', `[wsLiqProbe] 🔍 probing mint=${mint}`);
        try {
          await probeMint(mint);
        } catch (e) {
          appendDebugLine('ERR', `[wsLiqProbe] ❌ probeMint error for ${mint}: ${e.message}`);
          log(`[wsLiqProbe] ❌ probeMint error for ${mint}: ${e.message}`, 'QUOTE');
        } finally {
          running = Math.max(0, running - 1);
          const dur = Date.now() - t0;
          appendDebugLine('DONE', `[wsLiqProbe] ✅ done mint=${mint} dur=${dur}ms`);
          if (q.length > 0) setTimeout(() => pump(), MIN_GAP_MS_NOW()).unref?.();
        }
      })();
    }
  } catch (e) {
    appendDebugLine('FATAL', `[wsLiqProbe] 💥 pump() crashed: ${e.message}`);
    log(`[wsLiqProbe] 💥 pump() crashed: ${e.message}`, 'POOL');
    running = 0;
  }
}

/* ------------------------------ public API -------------------------------- */
export function startWsLiqProbe() {
  if (!ENABLED) {
    globalThis.enqueueWsProbe = () => {};
    globalThis.enqueueWsProbes = () => {};
    log(`[wsLiqProbe] ⛔ disabled`, 'POOL');
    return;
  }

  globalThis.enqueueWsProbe  = globalThis.enqueueWsProbe  || enqueueWsProbe;
  globalThis.enqueueWsProbes = globalThis.enqueueWsProbes || enqueueMany;

  globalThis._wsRouteReady   = globalThis._wsRouteReady   || new Set();
  globalThis._wsRouteDex     = globalThis._wsRouteDex     || new Map();
  globalThis._firstSeenLP    = globalThis._firstSeenLP    || new Map();
  globalThis._wsLiqSignals   = globalThis._wsLiqSignals   || new Map();

  globalThis.isRouteReady = (mint) => globalThis._wsRouteReady?.has(mint);
  globalThis.firstSeenLP  = (mint) => globalThis._firstSeenLP?.get(mint) || null;

  log(
    `[wsLiqProbe] 🔌 ready (parallel=${MAX_PARALLEL_NOW()}, gap=${MIN_GAP_MS_NOW()}ms, allow=[${DEX_ALLOWLIST.join(', ')}])`,
    'POOL'
  );
}

try {
  const activeRpc = rpc?.currentRpcUrl?.() || '(unknown)';
  log(`[wsLiqProbe] 🧩 Active RPC lanes: Helius + QuickNode → ${activeRpc}`, 'POOL');
} catch (e) {
  log(`[wsLiqProbe] ⚠️ RPC diagnostic unavailable: ${e.message}`, 'POOL');
}

try {
  globalThis._wsLiqSignals   = globalThis._wsLiqSignals   || new Map();
  globalThis.enqueueWsProbe  = globalThis.enqueueWsProbe  || enqueueWsProbe;
  globalThis.enqueueWsProbes = globalThis.enqueueWsProbes || enqueueMany;
  startWsLiqProbe();
} catch (e) {
  log(`[wsLiqProbe] ❌ failed to start: ${e.message}`, 'POOL');
}

export {
  jupQuoteProbe,
  enqueueWsProbe,
  enqueueMany as enqueueWsProbes,
  publishFirstRoute,
  updateWsLiqSignals,
  probeMint,
  pump,
  tryAdapt,
  appendDebugLine,
  getAvgProbeLatency
};

export default {
  startWsLiqProbe,
  enqueueWsProbe,
  enqueueWsProbes: enqueueMany
};
