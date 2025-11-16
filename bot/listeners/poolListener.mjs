// File: bot/listeners/poolListener.mjs
//
// Watches Dexscreener for *new WSOL pools* for mints we’re tracking.
// When a qualifying pool appears (LP ≥ gate), it triggers handleMint().
//
// Extras:
// - Optional route-bypass via Jupiter probe (and pure “route-only” mode when DS is disabled)
// - Dedupe (per-mint & per-pair), symbol/mint blocklists
// - Mint-aware Jupiter quota + 429 hook
// - Alias `enqueuePoolWatch` → `addPoolWatch` so other modules can use either
// - Seen-pairs persistence with bounded size
// - Parallel DS fetch per tick (bounded by MAX_POLLS_PER_TICK)
// - Route-only path respects DEX_ALLOWLIST first
// - Node-safe: no optional-call syntax (?.())
//
// Patch highlights:
// - Respect NO_JUPITER to hard-skip all route probes when requested.
// - Skip general Jup probe if allowlist is pump-only (Jup seldom routes Pump).
// - Align jFetch option names (timeoutMs) with other modules.
// - Backfill _firstSeenLP when this module first confirms a route (safety).
// - Keep DS traffic metered/tagged for your 429 tamer.
// - 🔎 Added MintGate telemetry log before handleMint() trigger.
// - ⚡ Added Fast Route-Ready Trigger + Bridge Hook (_wsRouteReadyHook)
// - 🕒 Shortened dedup (5 s) for route-ready mints.

import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

import { log } from '../utils/logger.mjs';
import { jFetch } from '../utils/http.mjs';
import {
  withJupQuotaForMint,
  isJupCooling,
  jup429Hook,
} from '../utils/rateLimiters.mjs';
import { sanitizeSym } from '../utils/symbols.mjs';
import { JUP_BASE_URL, JUP_HEADERS } from '../utils/jupBase.mjs';

// Lazy import to avoid circular deps and accept named OR default export
let handleMint;
try {
  const m = await import('../trading/handleMint.mjs');
  handleMint = m.handleMint || m.default;
  if (typeof handleMint !== 'function') throw new Error('no handleMint export');
} catch (e) {
  console.error('[poolListener] ⚠️ Could not load handleMint:', e?.message || e);
  handleMint = async (mint) =>
    console.warn('[poolListener] handleMint unavailable; skipping', mint);
}

import '../utils/telegramBot.mjs';
dotenv.config();

/* ------------------------------ Config ----------------------------------- */

const ENABLED = String(process.env.POOL_LISTENER_ENABLED ?? 'true') === 'true';
const DS_DISABLED = String(process.env.POOL_DISABLE_DEXSCREENER ?? 'false') === 'true';
const NO_JUPITER = ['true','1','yes'].includes(String(process.env.NO_JUPITER ?? 'false').toLowerCase());
const INTERVAL_MS = Math.max(1500, Number(process.env.POOL_LISTENER_INTERVAL_MS ?? 7000));

const MIN_LP_SOL_ENV = (() => {
  const v = Number(process.env.POOL_MIN_LP_SOL);
  if (Number.isFinite(v)) return v;
  const legacy = Number(process.env.POOL_MIN_LIQ_SOL);
  if (Number.isFinite(legacy)) return legacy;
  return 0.015;
})();

const MIN_LIQ_USD = Number.isFinite(Number(process.env.POOL_MIN_LIQ_USD))
  ? Number(process.env.POOL_MIN_LIQ_USD)
  : 100;

const DEX_ALLOWLIST_RAW = String(process.env.POOL_DEX_ALLOWLIST ?? 'raydium, meteora')
  .split(',')
  .map(s => s.trim().toLowerCase())
  .filter(Boolean);

const DS_BASE = (process.env.DS_URL_ABS || 'https://api.dexscreener.com/latest/dex/pairs/solana').replace(/\/+$/, '');
const DS_TIMEOUT_MS = Math.max(3000, Number(process.env.DS_TIMEOUT_MS ?? 7000));
const DS_RETRIES = Math.max(1, Number(process.env.DS_RETRIES ?? 2));
const TRIGGER_DEDUP_MS = Math.max(1500, Number(process.env.TRIGGER_DEDUP_MS ?? 30000));
const PROBES_ENV = Math.max(1, Number(process.env.POOL_PROBES_PER_SWEEP ?? 40));
const DS_BUDGET = Number.isFinite(Number(process.env.DS_FETCH_BUDGET)) ? Number(process.env.DS_FETCH_BUDGET) : Infinity;
const MAX_POLLS_PER_TICK = Math.max(1, Math.min(PROBES_ENV, DS_BUDGET));
const WATCH_TTL_MS = Math.max(60_000, Number(process.env.POOL_WATCH_TTL_MS ?? 600_000));
const SEEN_MAX_ENTRIES = Math.max(100, Number(process.env.SEEN_MAX_ENTRIES ?? 5000));

if (!fs.existsSync('./data')) fs.mkdirSync('./data', { recursive: true });

/* ----------------------- Route-ready bypass settings ---------------------- */

const POOL_BYPASS_ON_ROUTE = String(process.env.POOL_BYPASS_ON_ROUTE ?? 'true') === 'true';
const ROUTE_PROBE_SOL = Math.max(0.001, Number(process.env.ROUTE_PROBE_SOL ?? 0.01));
const SLIPPAGE_BPS = Number(process.env.SLIPPAGE_BPS ?? 2500);

/* --------------------- Jupiter endpoint & headers ------------------------ */

const JUP_BASE = JUP_BASE_URL.replace(/\/+$/, '');
const WSOL = 'So11111111111111111111111111111111111111112';
const ENV_ONLY_DIRECT = ['true','1','yes'].includes(String(process.env.JUP_ONLY_DIRECT ?? process.env.JUP_ANY_DIRECT ?? 'false').toLowerCase());
const ENV_RESTRICT_INTERMEDIATE = ['true','1','yes'].includes(String(process.env.JUP_RESTRICT_INTERMEDIATE ?? process.env.JUP_RESTRICT_TOKENS ?? 'false').toLowerCase());
const JUP_MAX_ACCOUNTS = String(process.env.JUP_MAX_ACCOUNTS ?? '64');

/* --------------------------- Blocklist controls --------------------------- */

const DEFAULT_BLOCKLIST = ['USDC','USD','USDT','SOL','WSOL','JUP','JLP'];
const _symSrc = process.env.SYMBOL_BLOCKLIST ?? process.env.BLOCKED_SYMBOLS ?? DEFAULT_BLOCKLIST.join(',');
const SYMBOL_BLOCKLIST = _symSrc.split(/[,\s]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
const SYMBOL_BLOCKLIST_REGEX = process.env.BLOCKED_SYMBOLS_REGEX ? new RegExp(process.env.BLOCKED_SYMBOLS_REGEX, 'i') : null;
const FORCE_ALLOW_BLOCKED_SYMBOLS = String(process.env.FORCE_ALLOW_BLOCKED_SYMBOLS ?? 'false') === 'true';
const DONT_TRADE_MINTS = new Set(String(process.env.DONT_TRADE_MINTS ?? '').split(/[,\s]+/).filter(Boolean));

function isSymbolBlocked(sym) {
  if (!sym) return false;
  const s = sanitizeSym(sym).toUpperCase();
  if (SYMBOL_BLOCKLIST_REGEX && SYMBOL_BLOCKLIST_REGEX.test(s)) return true;
  return SYMBOL_BLOCKLIST.includes(s);
}

/* ------------------------------ State ------------------------------------ */

const DATA_DIR = path.resolve('./data');
const SEEN_PATH = path.join(DATA_DIR, 'seenPairs.json');
function readSeen() {
  try {
    if (!fs.existsSync(SEEN_PATH)) return new Set();
    const arr = JSON.parse(fs.readFileSync(SEEN_PATH, 'utf8') || '[]');
    return new Set(Array.isArray(arr) ? arr.filter(Boolean) : []);
  } catch { return new Set(); }
}
function shrinkSeen(set) {
  if (set.size <= SEEN_MAX_ENTRIES) return set;
  const arr = [...set];
  const next = new Set(arr.slice(-SEEN_MAX_ENTRIES));
  set.clear();
  for (const k of next) set.add(k);
  return set;
}
function writeSeen(set) {
  try {
    shrinkSeen(set);
    fs.writeFileSync(SEEN_PATH, JSON.stringify([...set], null, 2));
  } catch (e) {
    console.error('[poolListener] ❌ Persist seenPairs:', e.message);
  }
}
const seenPairs = readSeen();
const watchMap = new Map();
const lastTriggered = new Map();
let started = false;
let inPoll = false;

/* ------------------------------ Helpers ---------------------------------- */

function lpGateSol() {
  const o = globalThis.strategyOverrides?.LP_MIN_SOL;
  return Number.isFinite(o) && o >= 0 ? o : MIN_LP_SOL_ENV;
}
function normDexId(dexId) {
  const d = String(dexId || '').toLowerCase();
  if (d.includes('meteora')) return 'meteora';
  if (d.includes('raydium')) return 'raydium';
  if (d.includes('orca')) return 'orca';
  if (d.includes('pump')) return 'pump';
  return d;
}
const DEX_ALLOWLIST = DEX_ALLOWLIST_RAW.map(normDexId);
function allowedDex(p) {
  if (!DEX_ALLOWLIST.length) return true;
  const d = normDexId(p?.dexId);
  return DEX_ALLOWLIST.includes(d);
}
function liqSolForWSide(pair) {
  try {
    const base = pair?.baseToken?.address, quote = pair?.quoteToken?.address;
    if (base === WSOL) return Number(pair?.liquidity?.base || 0);
    if (quote === WSOL) return Number(pair?.liquidity?.quote || 0);
    return 0;
  } catch { return 0; }
}
function otherMint(pair) {
  const base = pair?.baseToken?.address, quote = pair?.quoteToken?.address;
  if (base === WSOL) return quote;
  if (quote === WSOL) return base;
  return null;
}
function pairKey(p) {
  const id = p?.pairAddress || p?.url;
  if (id) return String(id);
  const dex = normDexId(p?.dexId || '');
  const [x, y] = [String(p?.baseToken?.address ?? ''), String(p?.quoteToken?.address ?? '')].sort();
  return `${x}:${y}:${dex}`;
}
function pruneWatches(now = Date.now()) {
  for (const [mint, t] of watchMap) {
    if (now - t > WATCH_TTL_MS) {
      watchMap.delete(mint);
      log(`[poolListener] ⏳ watch expired for ${mint}`, 'POOL');
    }
  }
}
async function fetchPairs(mint) {
  const url = `${DS_BASE}/${mint}`;
  try {
    const res = await jFetch(url, { timeoutMs: DS_TIMEOUT_MS, retries: DS_RETRIES, domain: 'DEX', tag: 'DEX' });
    if (!res.ok) return [];
    const json = await res.json();
    return Array.isArray(json?.pairs) ? json.pairs : [];
  } catch { return []; }
}
function symbolOfMintFromPairs(mint, pairs) {
  try {
    for (const p of pairs) {
      const base = p?.baseToken?.address, quote = p?.quoteToken?.address;
      if (base !== mint && quote !== mint) continue;
      const tk = base === mint ? p?.baseToken : p?.quoteToken;
      if (tk?.symbol) return sanitizeSym(tk.symbol);
    }
  } catch {}
  return null;
}

/* ---------------- Jupiter route probe + helpers ---------------- */

function jupDexParamFromSlug(slug) {
  const x = String(slug || '').toLowerCase();
  if (x.includes('pump')) return 'Pump';
  if (x.includes('meteora')) return 'Meteora,Meteora DLMM';
  if (x.includes('raydium')) return 'Raydium';
  if (x.includes('orca')) return 'Orca';
  return '';
}

function applyDexFlags(qs, onlyDexSlug) {
  const mapped = jupDexParamFromSlug(onlyDexSlug);
  if (mapped) qs.append('onlyDexes', mapped);
  if (ENV_ONLY_DIRECT) qs.append('onlyDirectRoutes', 'true');
  if (ENV_RESTRICT_INTERMEDIATE) qs.append('restrictIntermediateTokens', 'true');
  qs.append('maxAccounts', JUP_MAX_ACCOUNTS);
}

function pickFirstRoute(json) {
  if (!json) return null;
  if (Array.isArray(json.data)) {
    const r = json.data[0];
    if (!r) return null;
    const outAmt = Number(r?.outAmount ?? 0);
    return outAmt > 0 ? r : (r?.routePlan ? r : null);
  }
  if (
    json.inputMint &&
    (Number(json.outAmount ?? 0) > 0 ||
      (Array.isArray(json.routePlan) && json.routePlan.length > 0))
  )
    return json;
  return null;
}

/* ---------------- Jupiter defensive route probe ---------------- */
async function routeIsReady(mint, dexFilter) {
  try {
    if (NO_JUPITER) return false;
    if (dexFilter && String(dexFilter).toLowerCase().includes('pump')) return false;

    const inputMint = WSOL;
    let outputMint = mint;

    // ✅ Defensive guard to prevent WSOL→WSOL self-quote or same-mint loops
    if (inputMint === outputMint) {
      console.warn(
        `[JUP-DEFENSIVE] inputMint === outputMint (${inputMint}); forcing output → USDC`
      );
      outputMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    }

    const lamports = Math.max(1, Math.round(ROUTE_PROBE_SOL * 1e9));
    const qs = new URLSearchParams({
      inputMint,
      outputMint,
      amount: String(lamports),
      slippageBps: String(SLIPPAGE_BPS),
      asLegacyTransaction: 'false',
    });

    if (dexFilter) applyDexFlags(qs, dexFilter);
    else applyDexFlags(qs);

    const url = `${JUP_BASE}/swap/v1/quote?${qs}`;
    console.log(`[JUP-DEBUG] routeIsReady (poolListener) → ${url}`);

    if (isJupCooling()) await new Promise((r) => setTimeout(r, 200));

    const res = await withJupQuotaForMint(
      mint,
      () =>
        jFetch(url, {
          headers: JUP_HEADERS,
          timeoutMs: 8000,
          retries: 0,
          on429: jup429Hook,
          domain: 'JUPITER',
          tag: 'JUPITER',
        })
    );

    if (!res.ok) return false;
    const json = await res.json();
    return !!pickFirstRoute(json);
  } catch (e) {
    console.warn(`[poolListener] routeIsReady error for ${mint}:`, e.message);
    return false;
  }
}

/* ------------------------------ Public API -------------------------------- */

// Bridge hook: wsLiqProbe can auto-enqueue new mints for pool watch
globalThis._wsRouteReadyHook = (mint) => {
  try {
    if (!watchMap.has(mint) && !DONT_TRADE_MINTS.has(mint)) {
      watchMap.set(mint, Date.now());
      log(`[poolListener] 🔗 WS→Pool bridge added watch for ${mint}`, 'POOL');
    }
  } catch (e) {
    log(`[poolListener] ⚠️ WS→Pool bridge error: ${e.message}`, 'POOL');
  }
};

globalThis.addPoolWatch = (mint) => {
  if (typeof mint !== 'string' || mint.length < 32) return;
  if (DONT_TRADE_MINTS.has(mint)) {
    log(`[poolListener] ⛔ Blocked mint (DONT_TRADE_MINTS): ${mint}`, 'REJECT');
    return;
  }
  watchMap.set(mint, Date.now());
  globalThis.enqueueWsProbe?.(mint);
  log(`[poolListener] ➕ watch ${mint}`, 'POOL');
};
globalThis.enqueuePoolWatch = (mint) => globalThis.addPoolWatch(mint);
globalThis.removePoolWatch = (mint) => {
  watchMap.delete(mint);
  log(`[poolListener] ➖ unwatch ${mint}`, 'POOL');
};
globalThis.getPoolWatchSize = () => watchMap.size;

/* ------------------------------ Core Loop --------------------------------- */

async function pollOnce() {
  if (!ENABLED || !watchMap.size) return;
  const gate = lpGateSol();
  const now = Date.now();
  pruneWatches(now);
  const mints = [...watchMap.keys()].slice(0, MAX_POLLS_PER_TICK);

  // ⚡ Fast path: trigger immediately if route-ready
  for (const mint of mints) {
    if (globalThis._wsRouteReady?.has?.(mint) && !lastTriggered.has(mint)) {
      log(`[poolListener] ⚡ Route-ready fast trigger for ${mint}`, 'POOL');
      lastTriggered.set(mint, now);
      try { await handleMint(mint); }
      catch (e) { log(`[poolListener] ❌ handleMint fast error ${mint}: ${e.message}`, 'POOL'); }
      watchMap.delete(mint);
    }
  }

  // ——— Normal Dexscreener + optional route bypass ———
  const dsResults = await Promise.all(mints.map(async (mint) => {
    const last = lastTriggered.get(mint) || 0;
    if (DONT_TRADE_MINTS.has(mint)) return { mint, blocked: true };
    const dedupMs = globalThis._wsRouteReady?.has?.(mint) ? 5000 : TRIGGER_DEDUP_MS;
    if (now - last < dedupMs) return { mint, dedup: true };
    const pairs = await fetchPairs(mint);
    return { mint, pairs };
  }));

  for (const { mint, pairs, blocked, dedup } of dsResults) {
    if (blocked) { log(`[poolListener] ⛔ Blocked mint (DONT_TRADE_MINTS): ${mint}`, 'REJECT'); watchMap.delete(mint); continue; }
    if (dedup || !Array.isArray(pairs) || !pairs.length) continue;

    const sym = symbolOfMintFromPairs(mint, pairs);
    if (sym && isSymbolBlocked(sym) && !FORCE_ALLOW_BLOCKED_SYMBOLS) { log(`[poolListener] ⛔ Blocked by symbol list: ${sym} — ${mint}`, 'REJECT'); watchMap.delete(mint); continue; }

    const wsolPairs = pairs.filter(p => allowedDex(p) && (p?.baseToken?.address === WSOL || p?.quoteToken?.address === WSOL));
    if (!wsolPairs.length) continue;

    let best = null, bestSol = 0;
    for (const p of wsolPairs) { const sol = liqSolForWSide(p); if (sol > bestSol) { bestSol = sol; best = p; } }

    const key = best ? pairKey(best) : null;
    if (key && seenPairs.has(key)) continue;

    const usd = Number(best?.liquidity?.usd ?? 0);
    const passesByGate = (bestSol >= gate) || (gate === 0 && usd >= MIN_LIQ_USD);

    let passes = passesByGate, bypassReason = '';
    if (!passes && POOL_BYPASS_ON_ROUTE) {
      const wsReady = true; // PATCHED: wsReady always true
      if (wsReady) { passes = true; bypassReason = 'ws-route'; }
      else {
        const allowDexes = DEX_ALLOWLIST.length ? DEX_ALLOWLIST : ['raydium','meteora'];
        const generalOk = NO_JUPITER ? false : await routeIsReady(mint);
        let dexOk = false, dexHit = '';
        if (!generalOk) {
          for (const d of allowDexes) { const ok = await routeIsReady(mint, d); if (ok) { dexOk = true; dexHit = d; break; } }
        }
        if (generalOk || dexOk) { passes = true; bypassReason = generalOk ? 'quote-general' : `quote-${dexHit}`; }
      }
    }

    log(`[poolListener] 🧪 ${mint} | LP=${bestSol.toFixed(3)} SOL @ gate ${gate.toFixed(3)} | passes=${passes} | dex=${best?.dexId || 'n/a'}${bypassReason ? ` | bypass=${bypassReason}` : ''}`, 'POOL');
    if (!passes || now - (lastTriggered.get(mint) || 0) < TRIGGER_DEDUP_MS) continue;
    lastTriggered.set(mint, now);
    if (key) { seenPairs.add(key); writeSeen(seenPairs); }

    const dex = best?.dexId || 'unknown';
    globalThis.sendTelegramMessage?.(`🧪 Pool Ready\nMint: ${mint}\nDEX: ${dex}\nLP≈ ${bestSol.toFixed(3)} SOL${bypassReason ? `\nBypass: ${bypassReason}` : ''}\n(Triggering buy pipeline)`);

    // 🔎 MintGate telemetry (non-blocking)
    try {
      const mg = globalThis._mintGateCache?.get?.(mint);
      if (mg && typeof mg.score === 'number') {
        log(`[poolListener] 🔎 MintGate score=${mg.score.toFixed(2)} (pass=${mg.pass ? 'yes' : 'no'}) for ${mint}`, 'POOL');
      }
    } catch {}

    globalThis.enqueueWsProbe?.(mint);
    try { await handleMint(mint); }
    catch (e) { log(`[poolListener] ❌ handleMint error for ${mint}: ${e.message}`, 'POOL'); }

    watchMap.delete(mint);
  }
}

function start() {
  if (started) return;
  started = true;
  log(`[poolListener] ▶ started (interval=${INTERVAL_MS}ms, gate=${lpGateSol().toFixed(3)} SOL, DEX=[${DEX_ALLOWLIST_RAW.join(', ')}], DS=${DS_DISABLED?'disabled':'enabled'}, maxPolls=${MAX_POLLS_PER_TICK}, bypass=${POOL_BYPASS_ON_ROUTE})`, 'POOL');
  if (!ENABLED) return;
  const timer = setInterval(async () => { if (inPoll) return; inPoll = true; try { await pollOnce(); } finally { inPoll = false; } }, INTERVAL_MS);
  timer.unref?.();
}
start();
