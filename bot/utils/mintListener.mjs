// File: bot/utils/mintListener.mjs
// RPC-only mint listener (no Helius helpers). WS subscription + robust heartbeat.
// Additions:
// - AI wiring: route-ready & mint hints to global maps for gate/momentum
// - Optional telemetry sink (tools/telemetry.mjs) via dynamic import
// - Atomic heartbeat.json, smarter parse budget handling & retries
// - Explicit concurrency cap for parsed-tx fetches
// - Guarded TG pings (HTML-safe), skip-logs for early exits
// - Cross-process WS-subscribe lock
//
// Patch notes (this version):
// - Keep global route signal as Set: globalThis._wsRouteReady (Set<mint>).
// - Add markRouteHint(mint, venue?) that ALSO records venue in globalThis._wsRouteDex (Map<mint,{venue,ts}>).
// - TTL cleanup handled by per-mint timers; both Set and Map entries expire together.
// - Expose markRouteHint via export AND globalThis.noteRouteReady for legacy callers.
// - Add adaptive concurrency controller (enabled by default): starts at env PARSE_MAX_CONCURRENCY (default 8),
//   adapts between PARSE_ADAPT_MIN_CAP (6) and PARSE_ADAPT_MAX_CAP (10) based on avg latency and failure signals.
// - Emit minute-level INFO [RATE] and [TELEMETRY] lines and ADAPT logs when concurrency changes.
// - Token-bucket refill, legacy-compatible parseBudget display, and robust inflight watchdog remain intact.

import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import path from 'path';
import os from 'os';
import { PublicKey } from '@solana/web3.js';

// Import RPC router
import * as rpc from '../utils/rpcRouter.mjs';
const { currentRpcUrl, currentWsUrl } = rpc;

import { handleMint } from '../trading/handleMint.mjs';
globalThis._jupRestricted ??= new Map(); // mint → count
globalThis.noteJupRestriction = (mint) => {
  const c = (globalThis._jupRestricted.get(mint) || 0) + 1;
  globalThis._jupRestricted.set(mint, c);
  appendDebug(`[JUP-RESTRICT] ${mint} count=${c}`);
};

import './telegramBot.mjs';
import { touchHeartbeat, startHeartbeat } from './heartbeat.mjs';
import { getPublicKeyString } from './wallet.mjs';

/* ────────────────────────────── EventBus Bootstrap ──────────────────────────────
   Ensures one shared EventTarget exists globally, even if files load in any order.
   Prevents "lost route-ready events" when wsLiqProbe fires before mintListener loads.
─────────────────────────────────────────────────────────────────────────────── */
if (!(globalThis._wsLiqEventBus instanceof EventTarget)) {
  globalThis._wsLiqEventBus = new EventTarget();
  try { console.log('[bridge] 🧩 _wsLiqEventBus initialized'); } catch {}
}

/* 🧩 Ensure wsLiqProbe bridge is loaded (defines globalThis.enqueueWsProbe) */
import { startWsLiqProbe } from "../listeners/wsLiqProbe.mjs";

/* ─────────────────────────── Optional side-effects ───────────────────────── */
(async () => {
  try {
    await import('../listeners/poolListener.mjs');
  } catch {
    globalThis.addPoolWatch ??= () => {};
    globalThis.enqueuePoolWatch ??= () => {};
  }
})();
globalThis._wsRouteDex ??= new Map(); // Map<mint, { venue: string, ts: number }>


/// NOTE: New config knobs added below:
/// - PARSE_MAX_CONCURRENCY (env) -- how many getParsedTransaction in-flight concurrently
/// - PARSE_BUDGET_PER_MIN    (env) -- how many parses allowed per rolling minute (token-bucket refill)
/// - Adaptive controller knobs:
///    PARSE_ADAPT_ENABLED (true|false)
///    PARSE_ADAPT_MIN_CAP (int)
///    PARSE_ADAPT_MAX_CAP (int)
///    PARSE_ADAPT_INCR_MS (ms between adaptation decisions)
///    PARSE_ADAPT_LATENCY_UP_MS, PARSE_ADAPT_LATENCY_DOWN_MS -- thresholds for increasing/decreasing
/// These provide runtime tuning without editing code.

/* ──────────────────────────────── Env ───────────────────────────────────── */
const MINT_LISTENER_ENABLED       = String(process.env.MINT_LISTENER_ENABLED ?? 'true') === 'true';
const MINT_LISTENER_AUTOSTART     = String(process.env.MINT_LISTENER_AUTOSTART ?? 'true') === 'true';
const MINT_LOGS_FILTER            = (process.env.MINT_LOGS_FILTER || 'strict').toLowerCase();
// Backwards compatible env name kept in your original file for human friendliness.
// New canonical env: PARSE_BUDGET_PER_MIN
const MINT_PARSE_TX_MAX_PER_MIN   = Number(process.env.MINT_PARSE_TX_MAX_PER_MIN ?? 600);

const DEBUG_MINTS                 = String(process.env.DEBUG_MINTS ?? 'false') === 'true';
const HEARTBEAT_FILE              = process.env.HEARTBEAT_FILE || '/home/idriss/solana-sniper-bot/data/heartbeat.txt';
const HEARTBEAT_JSON              = process.env.HEARTBEAT_JSON || '/home/idriss/solana-sniper-bot/data/heartbeat.json';
const DEBUG_LOG                   = process.env.DEBUG_LOG || './data/mintDebug.log';
const POOL_WATCH_ON_MINT          = String(process.env.POOL_WATCH_ON_MINT ?? 'true') === 'true';
const WS_LIQ_PROBE_ENABLED        = String(process.env.WS_LIQ_PROBE_ENABLED ?? 'true') === 'true';
const BOT_INACTIVITY_MIN          = Number(process.env.BOT_INACTIVITY_MIN || 30);
const MINT_TG_NOTIFY              = String(process.env.MINT_TG_NOTIFY ?? 'false') === 'true';
const MINT_TG_SIG_LINK            = String(process.env.MINT_TG_SIG_LINK ?? 'true') === 'true';

// Parsing and concurrency
const PARSE_COMMITMENT = (process.env.PARSE_COMMITMENT || process.env.MINT_PARSE_COMMITMENT || 'confirmed').toLowerCase();
// default start cap; adaptive controller will start here on each restart (fresh-start)
const PARSE_MAX_CONCURRENCY = Number(process.env.PARSE_MAX_CONCURRENCY ?? 1);
const PARSE_RETRIES         = Number(process.env.PARSE_RETRIES ?? 2);
const PARSE_FIRST_DELAY_MS  = Number(process.env.PARSE_FIRST_DELAY_MS ?? 400);

// New env: PARSE_BUDGET_PER_MIN is the number of parsedTransaction calls allowed per rolling minute.
// Fallback to the older MINT_PARSE_TX_MAX_PER_MIN value for backward compatibility.
const PARSE_BUDGET_PER_MIN = Number(process.env.PARSE_BUDGET_PER_MIN ?? MINT_PARSE_TX_MAX_PER_MIN);

// Token-bucket refill interval and TTLs
const TOKEN_REFILL_INTERVAL_MS = Number(process.env.PARSE_TOKEN_REFILL_MS ?? 10000); // default 10s
const HINT_ROUTE_READY_TTL_MS = Number(process.env.HINT_ROUTE_READY_TTL_MS ?? 120_000);
const WS_STALE_MS             = Number(process.env.WS_STALE_MS ?? 180_000);

const MINT_ALLOWLIST = new Set(String(process.env.MINT_ALLOWLIST || '').split(',').map(s=>s.trim()).filter(Boolean));
const MINT_DENYLIST  = new Set(String(process.env.MINT_DENYLIST  || '').split(',').map(s=>s.trim()).filter(Boolean));

const BASE_DENYLIST = (() => {
  const builtIn = [
    'So11111111111111111111111111111111111111112', // WSOL
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
  ];
  const extra = String(process.env.MINT_BASE_DENYLIST_CSV || '').split(',').map(s=>s.trim()).filter(Boolean);
  return new Set([...builtIn, ...extra]);
})();

const MINT_LOGS_COMMITMENT = (() => {
  const c = String(process.env.MINT_LOGS_COMMITMENT || 'finalized').toLowerCase();
  return ['processed', 'confirmed', 'finalized'].includes(c) ? c : 'finalized';
})();

/* Adaptive controller knobs */
const PARSE_ADAPT_ENABLED = String(process.env.PARSE_ADAPT_ENABLED ?? 'true') === 'true';
const PARSE_ADAPT_MIN_CAP = Number(process.env.PARSE_ADAPT_MIN_CAP ?? 6);
const PARSE_ADAPT_MAX_CAP = Number(process.env.PARSE_ADAPT_MAX_CAP ?? 10);
const PARSE_ADAPT_STEP = Number(process.env.PARSE_ADAPT_STEP ?? 1);
const PARSE_ADAPT_INCR_MS = Number(process.env.PARSE_ADAPT_INCR_MS ?? 10_000); // eval every 10s by default
const PARSE_ADAPT_LATENCY_UP_MS = Number(process.env.PARSE_ADAPT_LATENCY_UP_MS ?? 800); // if avg latency > this -> decay
const PARSE_ADAPT_LATENCY_DOWN_MS = Number(process.env.PARSE_ADAPT_LATENCY_DOWN_MS ?? 300); // if avg latency < this -> boost
const PARSE_ADAPT_FAIL_RATE_THRESHOLD = Number(process.env.PARSE_ADAPT_FAIL_RATE_THRESHOLD ?? 0.05); // 5% failure triggers decay

/* ────────────────── pooled connections & boot logs ─────────────────── */
const rpcConn = rpc.getPrimaryConnection(MINT_LOGS_COMMITMENT);
const wsConn  = rpc.getScanConnection(MINT_LOGS_COMMITMENT);

console.log('[mintListener] booting…');
console.log(`[mintListener] config: filter=${MINT_LOGS_FILTER} parseBudget/min=${PARSE_BUDGET_PER_MIN} parseCommit=${PARSE_COMMITMENT} maxConc=${PARSE_MAX_CONCURRENCY} retries=${PARSE_RETRIES}`);

// Wait briefly for rpcRouter to finish initialization before printing the active RPC
setTimeout(() => {
  try {
    const url = currentRpcUrl?.() || '(not ready)';
    console.log(`[mintListener] using pooled RPC from rpcRouter -> ${url}`);
    console.log('[mintListener] 🧩 Active RPC lanes: Helius + QuickNode (weighted failover, hedge-enabled)');
  } catch {
    console.log('[mintListener] using pooled RPC from rpcRouter -> (unknown)');
  }
}, 500);

function classifyWs(ep) {
  if (!ep) return '(unknown)';
  const s = String(ep).toLowerCase();
  if (s.includes('quiknode') || s.includes('quicknode')) return 'QuickNode WS';
  if (s.includes('helius')) return 'Helius WS';
  if (s.includes('mainnet-beta.solana.com')) return 'Public WS';
  return 'WS';
}
function liveWsEndpoint(c) {
  return c?._rpcWebSocketEndpoint || c?._rpcWebSocket?._endpoint || c?._rpcWsEndpoint || c?._wsEndpoint || '';
}

(() => {
  const envFirst = (process.env.RPC_WS_URLS || process.env.RPC_WS || '').split(',')[0]?.trim() || '';
  const scanEnv  = (process.env.SCAN_RPC_URL || '').trim();
  if (scanEnv)  console.log(`[mintListener] SCAN_WS (env): ${classifyWs(scanEnv)} → ${scanEnv}`);
  if (envFirst) console.log(`[mintListener] WS (env first): ${classifyWs(envFirst)} → ${envFirst}`);
  setTimeout(() => {
    const ep = liveWsEndpoint(wsConn);
    if (ep) console.log(`[mintListener] WS (live from wsConn): ${classifyWs(ep)} → ${ep}`);
    else    console.log('[mintListener] WS (live): not exposed by web3 (OK)');
    const routerEp = currentWsUrl();
    if (routerEp) console.log(`[mintListener] WS (router primary): ${classifyWs(routerEp)} → ${routerEp}`);
  }, 500);
})();

// Attempt to print the active wallet pubkey so pm2 logs / stdout show it clearly.
try {
  const _pub = getPublicKeyString?.();
  if (_pub) console.log(`[mintListener] wallet owner: ${_pub}`);
} catch (e) {
  console.warn('[mintListener] wallet unavailable at startup:', e?.message || e);
}

/* ───────────────────────────── utils ───────────────────────────────── */
function escapeHtml(s = '') { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function bold(s) { return `<b>${escapeHtml(s)}</b>`; }
function code(s) { return `<code>${escapeHtml(s)}</code>`; }
function link(url, label = 'solscan') { const safe = String(url).replace(/"/g, '%22'); return `<a href="${safe}">${escapeHtml(label)}</a>`; }
function appendDebug(entry) { try { fs.mkdirSync(path.dirname(DEBUG_LOG), {recursive:true}); fs.appendFileSync(DEBUG_LOG, `[${new Date().toISOString()}] ${entry}\n`); } catch {} }
function tg(html) { if (!MINT_TG_NOTIFY) return; try { globalThis.sendTelegramMessage?.(html, { parse_mode: 'HTML' }); } catch {} }

// "skip telemetry" helper
function SKIP_LOG(reason, extra = {}) {
  try {
    const msg = { src: 'mintListener', reason, t: Date.now(), ...extra };
    appendDebug(`[skip] ${reason} ${JSON.stringify(extra)}`);
    // extra console log (diagnostic)
    try {
      console.log(`[mintListener] [skip] ${reason} -> ${Object.entries(extra).map(([k,v])=>`${k}=${JSON.stringify(v)}`).join(' | ')}`);
    } catch {}
    if (process.env.TELEMETRY_ENABLED === 'true') {
      (async () => {
        try {
          const mod = await import('../../tools/telemetry.mjs').catch(() => null);
          await mod?.emitTelemetry?.('mint.skip', msg);
        } catch {}
      })();
    }
  } catch {}
}

/* ─────────────── atomic JSON heartbeat ─────────────── */
function atomicWriteJson(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    const json = JSON.stringify(obj);
    fs.writeFileSync(tmp, json);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { console.warn('[mintListener] heartbeat.json write failed:', e?.message || e); } catch {}
  }
}
function writeHeartbeatJson() {
  const payload = {
    ts: new Date().toISOString(),
    t: Date.now(),
    pid: process.pid,
    ppid: process.ppid,
    label: 'mint',
    hostname: os.hostname?.() || undefined,
    uptimeSec: Math.round(process.uptime()),
    rssMB: Math.round(process.memoryUsage().rss / 1e6),
  };
  atomicWriteJson(HEARTBEAT_JSON, payload);
}

/* ───────────────────── program ids ─────────────────── */
function cleanBase58(s){return String(s??'').normalize('NFKC').replace(/[\u200B-\u200D\uFEFF\u200E\u200F\u202A-\u202E\u2066-\u2069]/g,'').trim();}
function resolveProgramId({ label, envValue, fallbackBase58, allowDisable = true }) {
  try {
    const raw = envValue ?? '';
    const cleaned = cleanBase58(raw);
    if (allowDisable && cleaned && /^(off|disable|disabled|none|null|false)$/i.test(cleaned)) {
      console.log(`[mintListener] ℹ️ ${label} disabled via env.`);
      return null;
    }
    const candidate = cleaned || fallbackBase58;
    return new PublicKey(candidate);
  } catch {
    try {
      const pk = new PublicKey(fallbackBase58);
      console.warn(`[mintListener] ⚠️ ${label} env invalid; falling back to ${fallbackBase58}`);
      return pk;
    } catch {
      console.error(`[mintListener] ❌ ${label} fallback failed — no valid program id`);
      return null;
    }
  }
}
const TOKEN_2019_CANON = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_CANON = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const TOKEN_2019 = resolveProgramId({ label: 'TOKEN_2019', envValue: process.env.TOKEN_2019 || TOKEN_2019_CANON, fallbackBase58: TOKEN_2019_CANON, allowDisable: false });
const TOKEN_2022 = resolveProgramId({ label: 'TOKEN_2022', envValue: process.env.TOKEN_2022, fallbackBase58: TOKEN_2022_CANON, allowDisable: true });

/* ─────────────────────────── state ─────────────────────────── */
const SIGNATURE_TTL_MS = Number.isFinite(Number(process.env.MINT_SIGNATURE_TTL_MS)) ? Number(process.env.MINT_SIGNATURE_TTL_MS) : 5 * 60_000;

const seenSignatures = new Map();
const recentMints = new Map();
const MINT_COOLDOWN_MS = Number.isFinite(Number(process.env.MINT_LISTENER_COOLDOWN_MS)) ? Number(process.env.MINT_LISTENER_COOLDOWN_MS) : 60_000;

globalThis._wsRouteReady = globalThis._wsRouteReady instanceof Set ? globalThis._wsRouteReady : new Set();
globalThis._mintHints    = globalThis._mintHints instanceof Map ? globalThis._mintHints : new Map();
globalThis._wsRouteDex   = globalThis._wsRouteDex instanceof Map ? globalThis._wsRouteDex : new Map();
globalThis._wsRouteHintTimers = globalThis._wsRouteHintTimers instanceof Map ? globalThis._wsRouteHintTimers : new Map();

const KNOWN_VENUES = ['raydium','meteora','orca','pump'];
function normalizeVenue(v) {
  if (!v) return null;
  const s = String(v).toLowerCase();
  for (const k of KNOWN_VENUES) if (s.includes(k)) return k;
  return 'general';
}

export function markRouteHint(mint, venueOrDex = 'General', ttlMs = HINT_ROUTE_READY_TTL_MS) {
  try {
    if (globalThis._wsRouteReady instanceof Map) {
      const s = new Set(globalThis._wsRouteReady.keys());
      globalThis._wsRouteReady = s;
    }
    globalThis._wsRouteReady.add(mint);
    const venue = normalizeVenue(venueOrDex) || 'general';
    try { globalThis._wsRouteDex.set(mint, { venue, ts: Date.now() }); } catch {}
    const existing = globalThis._wsRouteHintTimers.get(mint);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      try { globalThis._wsRouteReady.delete(mint); } catch {}
      try { globalThis._wsRouteDex.delete(mint); } catch {}
      try { globalThis._wsRouteHintTimers.delete(mint); } catch {}
    }, Math.min(ttlMs, 300_000));
    t.unref?.();
    globalThis._wsRouteHintTimers.set(mint, t);
  } catch {}
}
globalThis.noteRouteReady = markRouteHint;

function cooledDown(mint) { return (Date.now() - (recentMints.get(mint)||0)) > MINT_COOLDOWN_MS; }
function touchMint(mint) { recentMints.set(mint, Date.now()); }
function sweepSeen(){ const now = Date.now(); for (const [sig,ts] of seenSignatures) if (now - ts > SIGNATURE_TTL_MS) seenSignatures.delete(sig); }

/* ───────────────────── mint detection ───────────────────── */
function looksLikeMint(lines = []) {
  const j = Array.isArray(lines) ? lines.join(' ') : String(lines || '');
  const hasInit =
    j.includes('InitializeMint') || j.includes('Instruction: InitializeMint') ||
    j.includes('InitializeMint2') || j.includes('Instruction: InitializeMint2') ||
    j.includes('InitializeImmutableOwner') || j.includes('Instruction: InitializeImmutableOwner');
  const hasMintTo = j.includes('MintTo') || j.includes('Instruction: MintTo');
  if (MINT_LOGS_FILTER === 'init-only' || MINT_LOGS_FILTER === 'strict') return hasInit;
  if (MINT_LOGS_FILTER === 'mintto-only') return hasMintTo;
  return hasInit || hasMintTo;
}

/* ─────────────────── parsed tx helpers ─────────────────── */
async function getParsedTxOnce(signature) {
  const started = Date.now();
  try {
    const res = await rpcConn.getParsedTransaction(signature, {
      commitment: PARSE_COMMITMENT,
      maxSupportedTransactionVersion: 0
    });
    // record latency telemetry
    recordParseLatency(Date.now() - started, !!res);
    return res;
  } catch (e) {
    appendDebug(`[getParsedTransaction] ${signature} error: ${e?.message || e}`);
    recordParseLatency(Date.now() - started, false);
    return null;
  }
}

async function getParsedTxRetry(signature, tries = PARSE_RETRIES, firstDelayMs = PARSE_FIRST_DELAY_MS) {
  let delay = firstDelayMs;
  for (let i = 0; i < tries; i++) {
    const p = await getParsedTxOnce(signature);
    if (p) return p;
    if (i < tries - 1) {
      await new Promise(r => setTimeout(r, delay));
      delay = Math.min(delay * 2, 1500);
    }
  }
  return null;
}

function extractMintsFromParsedTx(pTx) {
  const out = new Set();
  const scanInstr = (ix) => {
    const p = ix?.parsed; if (!p) return;
    const t = (p.type || '').toLowerCase();
    if (t === 'initializemint' || t === 'initializemint2' || t === 'initializeimmutableowner' || t === 'mintto') {
      const m = p?.info?.mint || p?.info?.mintAccount;
      if (m) out.add(m);
    }
  };
  try {
    (pTx?.transaction?.message?.instructions || []).forEach(scanInstr);
    for (const inner of (pTx?.meta?.innerInstructions || [])) (inner?.instructions || []).forEach(scanInstr);
    for (const b of (pTx?.meta?.postTokenBalances || [])) if (b?.mint) out.add(b.mint);
  } catch (e) { appendDebug(`[extractMintsFromParsedTx] error: ${e?.message || e}`); }
  return out;
}

function passesLists(mint) {
  if (BASE_DENYLIST.has(mint)) return false;
  if (MINT_DENYLIST.size && MINT_DENYLIST.has(mint)) return false;
  if (MINT_ALLOWLIST.size && !MINT_ALLOWLIST.has(mint)) return false;
  return true;
}

/* ─────────────────────────── counters ─────────────────────────── */
let totalLogs = 0, totalSkipped = 0, totalMints = 0, lastMintTs = Date.now();
let winFrames = 0, winMatched = 0, winParsed = 0, winParseFail = 0;

// Legacy parseBudget integer kept for human-friendly display; token bucket is used for actual gating.
let parseBudget = MINT_PARSE_TX_MAX_PER_MIN;

// Token-bucket state for smoother refill (float allowed)
let parseBudgetTokens = PARSE_BUDGET_PER_MIN; // start full of allowed capacity
let parseInflight = 0;

// Telemetry state
const LATENCY_WINDOW_SIZE = Number(process.env.PARSE_LATENCY_WINDOW_SIZE ?? 60); // sample last N latencies
const latencySamples = []; // ms
let parseSuccessCount = 0;
let parseFailCount = 0;

function recordParseLatency(latencyMs, success=true) {
  try {
    latencySamples.push(latencyMs);
    if (latencySamples.length > LATENCY_WINDOW_SIZE) latencySamples.shift();
    if (success) parseSuccessCount++; else parseFailCount++;
    // keep counters bounded to window
    const total = parseSuccessCount + parseFailCount;
    if (total > LATENCY_WINDOW_SIZE * 10) { // safety trim rarely needed
      parseSuccessCount = Math.round(parseSuccessCount * 0.5);
      parseFailCount = Math.round(parseFailCount * 0.5);
    }
  } catch {}
}
function getAvgLatencyMs() {
  if (!latencySamples.length) return 0;
  const s = latencySamples.reduce((a,b)=>a+b,0);
  return s / latencySamples.length;
}
function getFailRate() {
  const s = parseSuccessCount + parseFailCount;
  if (!s) return 0;
  return parseFailCount / s;
}

// Adaptive concurrency state (fresh-start each run)
let adaptiveCap = Number(process.env.MAX_INFLIGHT_BUYS ?? 1);
let lastAdaptiveChangeAt = 0;
let lastAdaptiveAction = null;
let adaptInFlightAdjusting = false;

/* ───────────────── token bucket refill & logs ───────────────── */
setInterval(() => {
  try {
    const intervalsPerMinute = Math.max(1, Math.round(60000 / Math.max(1, TOKEN_REFILL_INTERVAL_MS)));
    const addPerInterval = (PARSE_BUDGET_PER_MIN / intervalsPerMinute);
    parseBudgetTokens = Math.min(PARSE_BUDGET_PER_MIN, parseBudgetTokens + addPerInterval);
    // Update human-readable parseBudget for backward compatibility / logs (rounded)
    parseBudget = Math.round(parseBudgetTokens);
  } catch (e) {}
}, TOKEN_REFILL_INTERVAL_MS).unref?.();

// Legacy once-a-minute log & top-up to ensure full refill on minute boundary (keeps old behavior intact)
// We will also emit INFO level live budget state every minute (as requested)
setInterval(() => {
  try {
    // Keep a display line that resembles previous behavior
    console.log(`[mintListener] ⏱️ last60s frames=${winFrames} matched=${winMatched} parsedTx=${winParsed} parseFail=${winParseFail} budget=${Math.round(parseBudgetTokens)}/${PARSE_BUDGET_PER_MIN} inflight=${parseInflight} cap=${adaptiveCap}`);
    // Also write a concise INFO-level RATE line for Doctor / monitoring
    const infoLine = `[mintListener] [RATE] budget=${Math.round(parseBudgetTokens)}/${PARSE_BUDGET_PER_MIN} inflight=${parseInflight} cap=${adaptiveCap} totalLogs=${totalLogs} skipped=${totalSkipped} mints=${totalMints}`;
    try { console.info(infoLine); } catch { console.log(infoLine); }
    // Telemetry summary line (one per minute)
    const avgLat = getAvgLatencyMs();
    const failRate = getFailRate();
    const successPct = (1 - failRate) * 100;
    const telemetryLine = `[mintListener] [TELEMETRY] avgLatency=${Math.round(avgLat)}ms success=${successPct.toFixed(2)}% failRate=${(failRate*100).toFixed(2)}% inflightCap=${adaptiveCap}`;
    try { console.info(telemetryLine); } catch { console.log(telemetryLine); }
    // Persist to debug log as well
    appendDebug(infoLine);
    appendDebug(telemetryLine);

    winFrames = winMatched = winParsed = winParseFail = 0;
    // Ensure token bucket never starves for long: top-up to at least min(parsed/min, current)
    parseBudget = Math.max(parseBudget, Math.round(parseBudgetTokens));
    // (do not forcibly zero/overwrite parseBudgetTokens here — token bucket refill handles it)
    // reset telemetry counters for next minute window (but keep latencySamples to smooth adaptation)
    parseSuccessCount = Math.round(parseSuccessCount * 0.5);
    parseFailCount = Math.round(parseFailCount * 0.5);
  } catch (e) {}
}, 60_000).unref?.();

/* ───────── inflight watchdog ───────── */
let lastInflight = 0, lastInflightChange = Date.now();
setInterval(() => {
  if (parseInflight !== lastInflight) {
    lastInflight = parseInflight;
    lastInflightChange = Date.now();
  } else if (parseInflight > 0 && Date.now() - lastInflightChange > 30_000) {
    const old = parseInflight;
    parseInflight = 0;
    appendDebug(`[heal] inflight reset (${old} → 0)`);
    console.log(`[mintListener] [heal] inflight reset (${old} → 0)`);
    lastInflightChange = Date.now();
  }
}, 10_000).unref?.();
console.log('[mintListener] 🩺 inflight watchdog armed (interval=10s, decay=30s)');

/* ───────────────── ADAPTIVE CONTROLLER ───────────────── */
// Adaptive controller: periodically examine avg latency and fail rate and adjust adaptiveCap
function tryAdaptConcurrency() {
  if (!PARSE_ADAPT_ENABLED) return;
  const now = Date.now();
  if (now - lastAdaptiveChangeAt < PARSE_ADAPT_INCR_MS) return; // throttle adapt checks
  const avgLat = getAvgLatencyMs();
  const failRate = getFailRate();

  // Decision: if latency is low and failRate low and we are below max cap -> increase
  if (avgLat > 0 && avgLat < PARSE_ADAPT_LATENCY_DOWN_MS && failRate <= PARSE_ADAPT_FAIL_RATE_THRESHOLD && adaptiveCap < PARSE_ADAPT_MAX_CAP) {
    const newCap = Math.min(PARSE_ADAPT_MAX_CAP, adaptiveCap + PARSE_ADAPT_STEP);
    const old = adaptiveCap;
    adaptiveCap = newCap;
    lastAdaptiveChangeAt = now;
    lastAdaptiveAction = `boost ${old}→${newCap} avgLat=${Math.round(avgLat)}ms failRate=${(failRate*100).toFixed(2)}%`;
    appendDebug(`[ADAPT] inflightBoost -> newCap=${adaptiveCap} avgLatency=${Math.round(avgLat)}ms failRate=${(failRate*100).toFixed(2)}%`);
    console.log(`[mintListener] [ADAPT] inflightBoost -> newCap=${adaptiveCap} avgLatency=${Math.round(avgLat)}ms failRate=${(failRate*100).toFixed(2)}%`);
    return;
  }

  // Decision: if latency high or failRate high and we are above min cap -> decrease
  if ((avgLat === 0 || avgLat >= PARSE_ADAPT_LATENCY_UP_MS || failRate > PARSE_ADAPT_FAIL_RATE_THRESHOLD) && adaptiveCap > PARSE_ADAPT_MIN_CAP) {
    const newCap = Math.max(PARSE_ADAPT_MIN_CAP, adaptiveCap - PARSE_ADAPT_STEP);
    const old = adaptiveCap;
    adaptiveCap = newCap;
    lastAdaptiveChangeAt = now;
    lastAdaptiveAction = `decay ${old}→${newCap} avgLat=${Math.round(avgLat)}ms failRate=${(failRate*100).toFixed(2)}%`;
    appendDebug(`[ADAPT] inflightDecay -> newCap=${adaptiveCap} avgLatency=${Math.round(avgLat)}ms failRate=${(failRate*100).toFixed(2)}%`);
    console.log(`[mintListener] [ADAPT] inflightDecay -> newCap=${adaptiveCap} avgLatency=${Math.round(avgLat)}ms failRate=${(failRate*100).toFixed(2)}%`);
    return;
  }
  // No change
}

// Run adapt controller on interval
setInterval(() => {
  tryAdaptConcurrency();
}, PARSE_ADAPT_INCR_MS).unref?.();

/* ─────────────────────────── handler ─────────────────────────── */
async function onLogFrame(frame, label) {
  try {
    touchHeartbeat(HEARTBEAT_FILE);
    writeHeartbeatJson();

    totalLogs++;
    winFrames++;

    const { logs = [], signature, err } = frame || {};
    if (!Array.isArray(logs) || !logs.length) return;
    if (!signature) return;
    if (err) { totalSkipped++; return; }

    if (totalLogs % 200 === 0) sweepSeen();
    if (seenSignatures.has(signature)) return;
    seenSignatures.set(signature, Date.now());

    if (!looksLikeMint(logs)) { totalSkipped++; return; }
    winMatched++;
    appendDebug(`[${label}] matched prefilter; sig=${signature}`);

    // --- Token-bucket check (smoother than "strict minute reset")
    // Need at least 1 token to proceed with parsing
    if (parseBudgetTokens < 1) {
      SKIP_LOG('parse_budget_exhausted', { sig: signature, tokens: Math.round(parseBudgetTokens), cap: PARSE_BUDGET_PER_MIN });
      totalSkipped++;
      return;
    }

    // Determine current effective concurrency cap (adaptiveCap could be changed)
    const curCap = adaptiveCap || PARSE_MAX_CONCURRENCY;

    // --- Inflight concurrency check (prevent too many concurrent getParsedTransaction)
    if (parseInflight >= curCap) {
      SKIP_LOG('parse_inflight_cap', { inflight: parseInflight, cap: curCap, sig: signature, tokens: Math.round(parseBudgetTokens) });
      totalSkipped++;
      return;
    }

    // Reserve a token and increment inflight
    parseBudgetTokens = Math.max(0, parseBudgetTokens - 1);
    parseInflight++;
    let pTx;
    try { pTx = await getParsedTxRetry(signature, PARSE_RETRIES, PARSE_FIRST_DELAY_MS); }
    finally { parseInflight = Math.max(0, parseInflight - 1); }

    if (!pTx) { winParseFail++; totalSkipped++; return; }

    // decrement legacy counter for display (approx)
    parseBudget = Math.max(0, Math.round(parseBudgetTokens));
    winParsed++;

    const keys = pTx?.transaction?.message?.accountKeys || [];
    const touchesToken = keys.some(k => {
      const pk = typeof k === 'string' ? k : (k?.pubkey?.toBase58?.() || k?.pubkey || k?.toString?.());
      const t2019 = TOKEN_2019?.toBase58?.();
      const t2022 = TOKEN_2022?.toBase58?.();
      return (t2019 && pk === t2019) || (t2022 && pk === t2022);
    });
    if (!touchesToken) { totalSkipped++; return; }

    const mints = extractMintsFromParsedTx(pTx);
    if (!mints.size) { totalSkipped++; return; }

    for (const mint of mints) {
      if (!passesLists(mint)) { appendDebug(`mint ${mint} blocked by allow/deny list`); continue; }
      if (!cooledDown(mint)) { appendDebug(`mint ${mint} throttled`); continue; }

      touchMint(mint);
      totalMints++;
      lastMintTs = Date.now();

      if (String(process.env.MINT_VERBOSE || 'false') === 'true') console.log(`[mintListener] 🆕 New mint: ${mint} (sig ${signature})`);
      appendDebug(`✅ Mint ${mint} from ${label} (sig ${signature})`);

      try {
        const arr = globalThis._mintHints.get(mint) || [];
        arr.push({ ts: Date.now(), source: 'mintListener', sig: signature });
        while (arr.length > 5) arr.shift();
        globalThis._mintHints.set(mint, arr);
      } catch {}

      if (MINT_TG_NOTIFY) {
        const base = `🪙 ${bold('New Mint Detected')}\n${bold('Mint')}: ${code(mint)}`;
        const tail = MINT_TG_SIG_LINK ? `\nTX: ${link(`https://solscan.io/tx/${signature}`)}` : '';
        try { globalThis.sendTelegramMessage?.(base + tail, { parse_mode: 'HTML' }); } catch {}
      }

      globalThis._seenForWatch = globalThis._seenForWatch || new Set();
      if (POOL_WATCH_ON_MINT && !globalThis._seenForWatch.has(mint)) {
        globalThis._seenForWatch.add(mint);
        globalThis.addPoolWatch?.(mint);
      }
      if (WS_LIQ_PROBE_ENABLED) globalThis.enqueueWsProbe?.(mint);
      markRouteHint(mint, 'General', HINT_ROUTE_READY_TTL_MS);

      if (process.env.TELEMETRY_ENABLED === 'true') {
        (async () => {
          try {
            const mod = await import('../../tools/telemetry.mjs').catch(() => null);
            await mod?.emitTelemetry?.('mint.detected', { mint, sig: signature, src: label, t: Date.now() });
          } catch {}
        })();
      }

      try { await handleMint(mint); }
      catch (e) { appendDebug(`handleMint(${mint}) error: ${e?.message || e}`); }
    }

    if (totalLogs % 25 === 0) console.log(`[mintListener] 📊 Logs: ${totalLogs} | Mints: ${totalMints} | Skipped: ${totalSkipped}`);
  } catch (e) { appendDebug(`[onLogFrame] error: ${e?.message || e}`); }
}

/* ───────── cross-process subscription lock ───────── */
const LOCK_FILE = path.resolve('./data/mintListener.lock');
function acquireLock() {
  try {
    fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
    const fd = fs.openSync(LOCK_FILE, 'wx');
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    fs.closeSync(fd);
    const cleanupLock = () => { try { fs.unlinkSync(LOCK_FILE); } catch {} };
    process.on('exit', cleanupLock);
    process.on('SIGINT', cleanupLock);
    process.on('SIGTERM', cleanupLock);
    return true;
  } catch {
    try {
      const stat = fs.statSync(LOCK_FILE);
      if (Date.now() - stat.mtimeMs > 5 * 60_000) {
        try { fs.unlinkSync(LOCK_FILE); } catch {}
        return acquireLock();
      }
    } catch {}
    return false;
  }
}

/* ───────────────────────────── start ───────────────────────────── */
export function startMintListener() {
  if (!MINT_LISTENER_ENABLED) { console.log('[mintListener] ⛔ Disabled by MINT_LISTENER_ENABLED=false'); return; }
  if (globalThis._mintListenerStarted) return;

  // Initialize adaptiveCap fresh from env start value (fresh-start on every restart)
  adaptiveCap = Math.max(PARSE_ADAPT_MIN_CAP, Math.min(PARSE_ADAPT_MAX_CAP, PARSE_MAX_CONCURRENCY || PARSE_ADAPT_MIN_CAP));

  const haveLock = acquireLock();
  if (!haveLock) {
    console.log('[mintListener] Another process holds the subscription lock — skipping WS subscribe in this instance.');
    globalThis._mintListenerStarted = true;
  }

  globalThis._mintListenerStarted = true;
  if (!String(process.env.SCAN_RPC_URL || '').trim()) console.warn('[mintListener] ⚠️ SCAN_RPC_URL not set — WS may not be pinned to QuickNode.');

  const stopHb = startHeartbeat({ file: HEARTBEAT_FILE, label: 'mint' });
  process.on('exit', () => { try { stopHb?.(); } catch {} });

  touchHeartbeat(HEARTBEAT_FILE);
  writeHeartbeatJson();
  setInterval(writeHeartbeatJson, 10_000).unref?.();

  if (WS_LIQ_PROBE_ENABLED) { try { startWsLiqProbe(); } catch (e) { console.error('[mintListener] ⚠️ startWsLiqProbe failed:', e?.message || e); } }

  const startupEp = (process.env.RPC_WS_URLS || process.env.RPC_WS || '').split(',')[0]?.trim() || '';
  console.log(`[mintListener] ✅ RPC onLogs subscriptions starting -> ${classifyWs(startupEp)}  commitment=${MINT_LOGS_COMMITMENT}`);
  let lastWsErrMsg = '', lastWsErrAt = 0, ws401Count = 0;

  try {
    wsConn._rpcWebSocket?.on?.('open',  () => console.log('[mintListener] WS open'));
    wsConn._rpcWebSocket?.on?.('close', (c) => console.warn('[mintListener] WS close', c));
    wsConn._rpcWebSocket?.on?.('error', (e) => {
      const m = String(e?.message || e || '');
      const now = Date.now();
      if (m.includes('401')) ws401Count++;
      if (m !== lastWsErrMsg || now - lastWsErrAt > 5000) {
        lastWsErrMsg = m;
        lastWsErrAt = now;
        console.warn('[mintListener] WS error', m);
      } else appendDebug(`[mintListener] WS err suppressed: ${m}`);
      if (m.includes('401') && ws401Count >= 3) {
        console.warn('[mintListener] WS 401 — check RPC_WS_URLS / SCAN_RPC_URL credentials.');
        try {
          const ep = { url: currentRpcUrl(), lastError: '401' };
          rpc.reportRpcFailure(ep, 'WS_401');
        } catch (err) {
          console.warn('[mintListener] reportRpcFailure safe-call failed:', err?.message);
        }
        ws401Count = 0;
      }
    });
  } catch {}

  const activeSubs = [];
  if (haveLock) {
    if (TOKEN_2019) {
      const id2019 = wsConn.onLogs(
      TOKEN_2019,
      (f) => onLogFrame(f, 'token-2019'),
      { commitment: MINT_LOGS_COMMITMENT, filter: 'all' }
    );
      activeSubs.push({ label: 'token-2019', id: id2019, pid: TOKEN_2019.toBase58() });
    }
    if (TOKEN_2022) {
      const id2022 = wsConn.onLogs(
      TOKEN_2022,
      (f) => onLogFrame(f, 'token-2022'),
      { commitment: MINT_LOGS_COMMITMENT, filter: 'all' }
    );
      activeSubs.push({ label: 'token-2022', id: id2022, pid: TOKEN_2022.toBase58() });
    } else console.log('[mintListener] ℹ️ TOKEN_2022 disabled — Token-2022 subscription is off.');
    if (!activeSubs.length) { console.error('[mintListener] ❌ No valid SPL-Token programs to subscribe.'); return; }
    console.log(`[mintListener] 📡 Subscribed: ${activeSubs.map(s => `${s.label}(${s.pid})#${s.id}`).join(', ')}`);
    // ✅ Safeguard: ensure wsLiqProbe starts after subscriptions
    setTimeout(() => {
      try {
        globalThis.startWsLiqProbe?.();
        console.log('[mintListener] 🟢 wsLiqProbe manually started');
      } catch (e) {
        console.error('[mintListener] wsLiqProbe restart failed:', e?.message || e);
      }
    }, 2000);

  } else console.log('[mintListener] ℹ️ subscription skipped due to lock; process remains running.');

  const cleanup = () => { try { for (const s of activeSubs) wsConn.removeOnLogsListener?.(s.id); } catch {} };
  process.on('SIGTERM', cleanup); process.on('SIGINT', cleanup);

  setInterval(() => {
    touchHeartbeat(HEARTBEAT_FILE);
    writeHeartbeatJson();
    try {
      if (globalThis._wsRouteReady instanceof Map) {
        for (const [k, v] of globalThis._wsRouteReady) if (!v?.ts || Date.now() - v.ts >= HINT_ROUTE_READY_TTL_MS) globalThis._wsRouteReady.delete(k);
      }
    } catch {}
    const minutes = (Date.now() - lastMintTs) / 60000;
    if (minutes >= BOT_INACTIVITY_MIN) { try { tg(`⚠️ No mints detected in last ${BOT_INACTIVITY_MIN} min.`); } catch {} lastMintTs = Date.now(); }
  }, Math.max(30_000, Math.min(WS_STALE_MS, 120_000))).unref?.();
}

if (import.meta.url === `file://${process.argv[1]}`) startMintListener();
else if (MINT_LISTENER_AUTOSTART && MINT_LISTENER_ENABLED) setTimeout(startMintListener, 0);

// ... existing code ...

setInterval(() => {
  tryAdaptConcurrency();
}, PARSE_ADAPT_INCR_MS).unref?.();

const INFLIGHT_ADAPTIVE = String(process.env.INFLIGHT_ADAPTIVE ?? 'true') === 'true';
const INFLIGHT_MIN = Number(process.env.INFLIGHT_MIN ?? 3);
const INFLIGHT_MAX = Number(process.env.INFLIGHT_MAX ?? 10);
let inflightAdaptLast = 0;

function inflightAdaptiveStep() {
  if (!INFLIGHT_ADAPTIVE) return;
  const now = Date.now();
  if (now - inflightAdaptLast < 30_000) return; // throttle to every 30s
  inflightAdaptLast = now;

  const avgLat = getAvgLatencyMs();
  const failRate = getFailRate();

  // 🧠 Skip adaptation during idle (no latency samples or no inflight)
  if (avgLat === 0 && parseInflight === 0) {
    appendDebug(`[ADAPT] idle → holdCap=${adaptiveCap}`);
    return;
  }

  let newCap = adaptiveCap;
  if (avgLat > 0 && avgLat < 120 && failRate < 0.4 && adaptiveCap < INFLIGHT_MAX) {
    newCap = Math.min(INFLIGHT_MAX, adaptiveCap + 1);
    console.log(`[mintListener] [ADAPT] inflightBoost -> newCap=${newCap} avgLat=${Math.round(avgLat)}ms failRate=${(failRate * 100).toFixed(1)}%`);
    appendDebug(`[ADAPT] inflightBoost -> newCap=${newCap}`);
  } else if ((avgLat > 400 || failRate > 0.6) && adaptiveCap > INFLIGHT_MIN) {
    newCap = Math.max(INFLIGHT_MIN, adaptiveCap - 1);
    console.log(`[mintListener] [ADAPT] inflightDecay -> newCap=${newCap} avgLat=${Math.round(avgLat)}ms failRate=${(failRate * 100).toFixed(1)}%`);
    appendDebug(`[ADAPT] inflightDecay -> newCap=${newCap}`);
  } else {
    appendDebug(`[ADAPT] hold steady -> cap=${adaptiveCap} avgLat=${Math.round(avgLat)}ms failRate=${(failRate * 100).toFixed(1)}%`);
  }
  adaptiveCap = newCap;
}


setInterval(() => {
  try { inflightAdaptiveStep(); } catch (e) {
    appendDebug(`[ADAPT] inflightAdaptiveStep error: ${e?.message || e}`);
  }
}, 30_000).unref?.();

console.log('[mintListener] 🧩 Inflight Adaptive Control active (interval=30s)');
//////////////////////////////////////////////////////////////

/* ──────────────────────────── AUTO-REBINDER WATCHER ────────────────────────────
   Detects missing WS frames for >60 s and auto-rotates to next provider (Syndica→Helius→Public)
   Silent, in-memory only, logs to console + ./data/mintDebug.log
─────────────────────────────────────────────────────────────────────────────── */

let lastFrameCount = 0;
setInterval(async () => {
  try {
    // snapshot current frame counter from adaptive loop
    const framesNow = winFrames;
    if (framesNow === lastFrameCount) {
      const ts = new Date().toISOString();
      const msg = `[${ts}] [WS-REBIND] frames=0 → rotating provider (reason="stale_frames")`;
      console.log(msg);
      appendDebug(msg);
      try {
        // dynamic import avoids circular dependency
        const rpcRouter = await import('../utils/rpcRouter.mjs');
        const rotateFailover = rpcRouter.rotateFailover || globalThis.rotateFailover;
        if (typeof rotateFailover === 'function') {
          rotateFailover('stale_frames');
        } else {
          appendDebug(`[${ts}] [WS-REBIND] rotateFailover unavailable`);
        }
        // rebuild connection & re-subscribe
        const newConn = rpcRouter.getScanConnection?.(MINT_LOGS_COMMITMENT);
        if (newConn) {
          wsConn._rpcWebSocket?.close?.(1000, 'rebinder');
          wsConn = newConn;
          const id2019 = TOKEN_2019 ? wsConn.onLogs(TOKEN_2019, (f) => onLogFrame(f, 'token-2019'), MINT_LOGS_COMMITMENT) : null;
          const id2022 = TOKEN_2022 ? wsConn.onLogs(TOKEN_2022, (f) => onLogFrame(f, 'token-2022'), MINT_LOGS_COMMITMENT) : null;
          const info = `[${ts}] [WS-REBIND] re-subscribed: ${[
            id2019 ? `token-2019#${id2019}` : null,
            id2022 ? `token-2022#${id2022}` : null,
          ].filter(Boolean).join(', ')}`;
          console.log(info);
          appendDebug(info);
        }
      } catch (err) {
        const ts = new Date().toISOString();
        appendDebug(`[${ts}] [WS-REBIND] error ${err?.message || err}`);
      }
    }
    lastFrameCount = framesNow;
  } catch (err) {
    appendDebug(`[${new Date().toISOString()}] [WS-REBIND] watcher error ${err?.message || err}`);
  }
}, 60_000).unref?.();

console.log('[mintListener] 🧠 WS Auto-Rebinder active (interval=60 s)');

// ─────────────────────────── Catch-up for early route events ───────────────────────────
// If wsLiqProbe dispatched events before mintListener finished loading, replay them now.
if (globalThis._wsRouteReady?.size > 0) {
  for (const mint of Array.from(globalThis._wsRouteReady)) {
    try {
      console.log(`[mintListener] 🪄 catch-up route-ready for ${mint}`);
      await handleMint(mint);
    } catch (err) {
      console.error(`[mintListener] ⚠️ catch-up failed for ${mint}: ${err.message}`);
    }
  }
}

// ─────────────────────────── Ensure Route Bridge runs after startup ───────────────────────────
setTimeout(() => {
  import("../listeners/routeBridge.mjs")
    .then(() => console.log("[mintListener] 🔁 RouteBridge module loaded"))
    .catch(err => console.error("[mintListener] ⚠️ Failed to load RouteBridge:", err.message));
}, 3000);

console.log("[mintListener] ✅ Final Route Bridge active — listening for route-ready events");
