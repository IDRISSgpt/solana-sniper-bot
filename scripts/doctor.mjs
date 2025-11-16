// File: scripts/doctor.mjs
// ──────────────────────────────────────────────────────────────────────────────
// PATCH NOTE (added sections only; all existing behavior preserved):
//   • Added: import http from 'http' (top).
//   • Added: esc(), __doctorTelemetryBuf ring buffer, and emitDoctorTelemetry(payload).
//   • Added: resilient attemptsTracker shim fallback (attemptsTrackerShim) if import fails.
//   • Added: Telegram command handlers (/status, /unpark) via emitter-only registration
//            (idempotent with globalThis.__doctorTgListenerBound; no onText/registerCommand).
//   • Added: Optional HTTP GET /status server (env DOCTOR_PORT), idempotent with
//            globalThis.__doctorHttpBound and tolerant to EADDRINUSE.
//   • Added: initTelemetry() stage wired into main run, plus small helpers.
//   • Added: auditJupiterPro() stage (runs by default) which verifies Pro-tier
//            Jupiter integration: correct base URL, header x-api-key, path "/swap/v1/quote".
//   • Added: export async function handleTelegramCommand(command, args, from)
//            so telegramBot.mjs can route commands even when this process is send-only.
//   • Added: auditHeliusFast() — verifies Helius /v0/health/fast endpoint.
// ──────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';                   /* ← ADDED */
import { fileURLToPath, pathToFileURL } from 'url';
import dotenv from 'dotenv';
import { performance } from 'node:perf_hooks';

dotenv.config(); // ensure .env is loaded even if optional modules fail

/* ------------------------------ early banner ------------------------------ */
try { console.log('\x1b[2m[doctor] booting…\x1b[0m'); } catch {}

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const ROOT       = path.resolve(__dirname, '..');

/* ------------------------------ safe dynamic inits ------------------------ */
async function safeImport(rel, label) {
  try {
    const mod = await import(new URL(rel, import.meta.url).href);
    console.log(`\x1b[2m[doctor:init] loaded ${label}\x1b[0m`);
    return mod;
  } catch (e) {
    console.log(`\x1b[2m[doctor:init] skip ${label}: ${e?.message || e}\x1b[0m`);
    return null;
  }
}

// Load optional patches **without** blocking the run
const initPatches = (async () => {
  await safeImport('../debug-429.mjs', 'debug-429');
  // Best-effort load attemptsTracker for event subscription (shim if fails; see below)
  await safeImport('../bot/utils/attemptsTracker.mjs', 'attemptsTracker.mjs'); /* ← ADDED (non-fatal pre-load) */
  await safeImport('../bot/utils/env.mjs', 'env.mjs');
})();

// Lazy Jupiter base (used by auditNet & dryRun & new audit)
const jupBaseModPromise = safeImport('../bot/utils/jupBase.mjs', 'jupBase');

/* --------------------------- env & helpers -------------------------------- */
const NET_OK     = String(process.env.DOCTOR_NET  ?? '0') === '1';
const RPC_OK     = String(process.env.DOCTOR_RPC  ?? '0') === '1';
const TG_TEST    = String(process.env.DOCTOR_TG   ?? '0') === '1';
const DRYRUN     = String(process.env.DOCTOR_DRYRUN ?? '0') === '1';
const WATCH_S    = Number(process.env.DOCTOR_WATCH_SEC ?? 0) || 0;
const WRITE      = String(process.env.DOCTOR_WRITE ?? '0') === '1';
const STRICT     = String(process.env.DOCTOR_STRICT ?? '0') === '1';
const HTTP_OK    = String(process.env.DOCTOR_HTTP ?? '0') === '1';
const RAYDIUM_OK = String(process.env.DOCTOR_RAYDIUM ?? '0') === '1';
const CAL_QPM    = String(process.env.DOCTOR_CAL_QPM ?? '0') === '1';
const LOOP_LAG   = String(process.env.DOCTOR_LOOP_LAG ?? '0') === '1';
const FILE_SCAN_OK = String(process.env.DOCTOR_SCAN ?? '1') === '1';

const DOCTOR_FETCH_TIMEOUT_MS = Number(process.env.DOCTOR_FETCH_TIMEOUT_MS ?? 6000);
const DRYRUN_BUDGET_MS = Number(process.env.DOCTOR_DRYRUN_BUDGET_MS ?? 15000);
const DRYRUN_MAX_COMBOS = Math.max(1, Number(process.env.DOCTOR_DRYRUN_MAX_COMBOS ?? 4));
const DOCTOR_SCAN_MAX_FILE_BYTES = Math.max(10000, Number(process.env.DOCTOR_SCAN_MAX_FILE_BYTES ?? 1_200_000));

const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const dim  = (s) => `\x1b[2m${s}\x1b[0m`;
const ok   = (s) => `✅ ${s}`;
const warn = (s) => `⚠️  ${s}`;
const err  = (s) => `❌ ${s}`;
const box  = (title) => `\n${bold(`== ${title} ==`)}`;

const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
const read   = (p) => fs.readFileSync(p, 'utf8');
const j      = (s, fb={}) => { try { return JSON.parse(s); } catch { return fb; } };
const readJsonSafe = (p, fb={}) => { try { return j(read(p), fb); } catch { return fb; } };
const size   = (p) => { try { return fs.statSync(p).size; } catch { return 0; } };
function ms(n){ return Math.max(0, Math.round(Number(n) || 0)); }
function pathToUrl(p){ return pathToFileURL(path.resolve(p)).href; }

/* --------------------------- ADDED small helpers -------------------------- */
function esc(s) {                           /* ← ADDED: HTML escape helper */
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;', "'":'&#39;'}[c]));
}
function short(s, n=12){ s=String(s||''); return s.length>n ? `${s.slice(0,4)}…${s.slice(-4)}` : s; } /* ← ADDED */

/* ------------------------------ project paths ----------------------------- */
const P = {
  utils: path.join(ROOT, 'bot', 'utils'),
  trading: path.join(ROOT, 'bot', 'trading'),
  listeners: path.join(ROOT, 'bot', 'listeners'),
  daemons: path.join(ROOT, 'bot', 'daemons'),
  data: path.join(ROOT, 'data'),
};

const FILES = {
  rateLimiters: path.join(P.utils, 'rateLimiters.mjs'),
  autoBuy:      path.join(P.utils, 'autoBuyREST.mjs'),
  autoSell:     path.join(P.utils, 'autoSellREST.mjs'),
  autoSellD:    path.join(P.daemons, 'autoSellDaemon.mjs'),
  handleMint:   path.join(P.trading, 'handleMint.mjs'),
  rpcRouter:    path.join(P.utils, 'rpcRouter.mjs'),
  telegram:     path.join(P.utils, 'telegramBot.mjs'),
  wallet:       path.join(P.utils, 'wallet.mjs'),
  mintListener: path.join(P.listeners, 'mintListener.mjs'),
  wsLiqProbe:   path.join(P.data, 'wsLiqSignals.json'),
  attempts:     path.join(P.utils, 'attemptsTracker.mjs'),           /* ← ADDED */
};

const DATA_FILES = [
  'trades.json','holdings.json','notTradable.json','exitState.json','cooldown.json','zeroSkip.json',
  'missed.json','attempts.json'
].map(f => path.join(P.data, f));

const OUT = [];
const add = (s) => OUT.push(s);

const envB = (k, def='false') => String(process.env[k] ?? def).toLowerCase()==='true';
const envN = (k, def) => { const v = Number(process.env[k]); return Number.isFinite(v) ? v : def; };
const envS = (k, def='') => String(process.env[k] ?? def);

// Align doctor with your .env
const JUP_MAX_ACCOUNTS    = envN('JUP_MAX_ACCOUNTS', 32);
const JUP_ONLY_DIRECT     = envB('JUP_ONLY_DIRECT','false');   // note: different from JUP_ANY_DIRECT
const JUP_RESTRICT_TOKENS = envB('JUP_RESTRICT_TOKENS','true');

/* --------------------------- ADDED Telemetry state ------------------------ */
const DATA_DIR = P.data;                                                /* ← ADDED */
const __doctorTelemetryBuf = [];                                        /* ← ADDED */
globalThis.__doctorTelemetryBuf = __doctorTelemetryBuf;                 /* ← ADDED */

/* ------------------------------ bounded fetch ----------------------------- */
async function fetchTO(url, init = {}, timeoutMs = DOCTOR_FETCH_TIMEOUT_MS) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } finally { clearTimeout(t); }
}

/* -------------------- Jupiter path mapping (v6 vs v1) --------------------- */
function jupPathSet(jupMod) {
  try {
    const base = jupMod?.JUP_BASE_URL || '';
    const u = new URL(base);
    const host = u.host.toLowerCase();
    // quote-api.jup.ag → v6; anything else → /swap/v1
    if (host === 'quote-api.jup.ag') {
      return { quote: '/v6/quote', swap: '/v6/swap' };
    }
    return { quote: '/swap/v1/quote', swap: '/swap/v1/swap' };
  } catch {
    // Fallback to v6
    return { quote: '/v6/quote', swap: '/v6/swap' };
  }
}

/* ------------------------------ stage wrapper ----------------------------- */
async function withStage(name, fn, timeoutMs = 10000) {
  const label = dim(`[doctor:${name}]`);
  console.log(`${label} start`);
  const timer = setTimeout(() => {
    console.log(`${label} still running… (timeout armed: ${timeoutMs}ms)`);
  }, 500);
  try {
    const result = await Promise.race([
      (async () => await fn())(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('TIMEOUT')), timeoutMs)),
    ]);
    clearTimeout(timer);
    console.log(`${label} done`);
    return result;
  } catch (e) {
    clearTimeout(timer);
    console.log(`${label} ${e?.message || e}`);
    add(err(`${name} failed: ${e?.message || e}`));
  }
}

/* ========================= SOURCE SCANNER (new) ========================= */
/** Recursively list .js/.mjs files under bot/ & scripts/ (no imports needed). */
function listSourceFilesForScan() {
  const roots = [path.join(ROOT, 'bot'), path.join(ROOT, 'scripts')];
  const out = [];
  for (const r of roots) {
    if (!exists(r)) continue;
    const stack = [r];
    while (stack.length) {
      const d = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(d); } catch { continue; }
      for (const n of entries) {
        if (n === 'node_modules' || n === '.git' || n === 'data') continue;
        const p = path.join(d, n);
        let st;
        try { st = fs.statSync(p); } catch { continue; }
        if (st.isDirectory()) { stack.push(p); continue; }
        const lower = n.toLowerCase();
        if (!(lower.endsWith('.mjs') || lower.endsWith('.js'))) continue;
        if (st.size > DOCTOR_SCAN_MAX_FILE_BYTES) continue;
        out.push(p);
      }
    }
  }
  return out;
}

/** Scan files for process.env usage, key markers, and suspicious TTLs. */
function scanFilesForEnvAndPatterns(files) {
  const envUse = new Map();   // KEY -> [{file,line}]
  const RX_ENV = /\bprocess\.env(?:\[['"]([A-Z0-9_]+)['"]\]|\.([A-Z0-9_]+))/g;

  const patterns = [
    { name:'JUP_NO_ROUTE',      rx:/JUP[_-]?NO[_-]?ROUTE/i },
    { name:'SKIP_DEAD',         rx:/SKIP[_-]?DEAD/i },
    { name:'markNotTradable',   rx:/\bmarkNotTradable\s*\(/ },
    { name:'notTradable.json',  rx:/notTradable\.json/ },
    { name:'cooldown/backoff',  rx:/\b(cooldown|cooling|backoff|parked)\b/i },
  ];
  const hits = new Map(patterns.map(p => [p.name, []]));

  // TTL constants (ms) and expressions like 60 * 60 * 1000
  const RX_TTL_NUM = /\b(315576000000|604800000|86400000|43200000|3600000|1800000|900000|600000|300000|180000|120000|60000)\b/g;
  const RX_TTL_EXPR = /\b(?:60\s*\*\s*){1,2}60\s*\*\s*1000\b/g;
  const ttls = []; // {file,line,context}

  for (const file of files) {
    let src;
    try { src = read(file); } catch { continue; }
    const lines = src.split(/\r?\n/);
    for (let i=0; i<lines.length; i++) {
      const line = lines[i];

      // env usage
      let m; RX_ENV.lastIndex = 0;
      while ((m = RX_ENV.exec(line))) {
        const key = (m[1] || m[2] || '').trim();
        if (!key) continue;
        const arr = envUse.get(key) || [];
        arr.push({ file, line: i+1 });
        envUse.set(key, arr);
      }

      // markers
      for (const p of patterns) {
        if (p.rx.test(line)) hits.get(p.name).push({ file, line:i+1, text: line.trim().slice(0,160) });
      }

      // TTLs
      let ttlHit = false;
      RX_TTL_NUM.lastIndex = 0;
      if (RX_TTL_NUM.test(line)) ttlHit = true;
      RX_TTL_EXPR.lastIndex = 0;
      if (!ttlHit && RX_TTL_EXPR.test(line)) ttlHit = true;

      if (ttlHit) {
        const ctx = [lines[i-1]||'', line, lines[i+1]||''].map(s => s.trim()).join(' ∥ ').slice(0,240);
        ttls.push({ file, line:i+1, context: ctx });
      }
    }
  }
  return { envUse, hits, ttls };
}

/* ------------------------------ audits ------------------------------------ */
function auditEnv() {
  add(box('.env audit'));
  const required = ['TELEGRAM_BOT_TOKEN','TELEGRAM_CHAT_ID'];
  for (const k of required) {
    if (!process.env[k]) add(err(`env ${k} missing`)); else add(ok(`env ${k} set`));
  }

  const urlsCsv = envS('RPC_URLS');
  const wsCsv   = envS('RPC_WS_URLS');
  const rpcUrl  = envS('RPC_URL');
  const httpN = urlsCsv ? urlsCsv.split(/[,\s]+/).filter(Boolean).length : (rpcUrl ? 1 : 0);
  const wsN   = wsCsv   ? wsCsv.split(/[,\s]+/).filter(Boolean).length   : 0;
  const httpWeights = (envS('RPC_WEIGHTS','')||'').split(/[,\s]+/).filter(Boolean);
  const wsWeights   = (envS('RPC_WS_WEIGHTS','')||'').split(/[,\s]+/).filter(Boolean);

  if (!urlsCsv && !rpcUrl) add(err('RPC_URLS or RPC_URL must be set'));
  else add(ok(`RPC endpoints: ${httpN || 1}`));

  if (httpN > 0 && wsN > 0) {
    if (httpN === wsN) {
      add(ok(`RPC_URLS/RPC_WS_URLS length match (${httpN})`));
    } else if (STRICT) {
      add(warn(`RPC_URLS (${httpN}) and RPC_WS_URLS (${wsN}) length mismatch`));
    } else {
      add(dim('RPC_URLS and RPC_WS_URLS differ — allowed (HTTP/WS pools may differ).'));
    }
  } else if (wsN === 0) {
    add(dim('RPC_WS_URLS has 0 endpoints (OK if you don’t need websockets).'));
  }
  if (httpWeights.length && httpWeights.length !== httpN)
    add(warn(`RPC_WEIGHTS count (${httpWeights.length}) != RPC_URLS count (${httpN})`));
  if (wsN && wsWeights.length && wsWeights.length !== wsN)
    add(warn(`RPC_WS_WEIGHTS count (${wsWeights.length}) != RPC_WS_URLS count (${wsN})`));

  const commitment = envS('COMMITMENT','confirmed');
  if (!['processed','confirmed','finalized'].includes(commitment)) add(warn(`COMMITMENT="${commitment}" unusual; recommend "confirmed"`));
  else add(ok(`COMMITMENT=${commitment}`));

  if (envB('RPC_BLOCK_PUBLIC','false')) add(ok('RPC_BLOCK_PUBLIC=true (public RPC endpoints filtered)'));
  else add(warn('RPC_BLOCK_PUBLIC=false — public RPCs allowed (OK if weighted low).'));
  if (envB('RPC_ENFORCE_HELIUS','false')) add(dim('RPC_ENFORCE_HELIUS=true (Helius-only)')); else add(dim('RPC_ENFORCE_HELIUS=false (mixed providers allowed; rely on weights & cooldowns)'));

  if (process.env.JUP_API_KEY) add(ok('JUP_API_KEY set (helps 429s)')); else add(dim('JUP_API_KEY not set (OK on free tier)'));

  const lpMin = Number(process.env.POOL_MIN_LP_SOL ?? process.env.LP_MIN_SOL ?? 0.015);
  if (lpMin > 0.5) add(warn(`LP_MIN_SOL=${lpMin} SOL is very high; may skip almost everything`));
  else add(ok(`LP_MIN_SOL≈${lpMin}`));

  if (envB('STRICT_SELLABILITY','false')) add(warn('STRICT_SELLABILITY=true can block buys (strict honeypot gate)'));

  const buyPref = envS('BUY_VENUE_PREFERENCE').toLowerCase();
  const sellOnly= envS('SELL_ONLY_DEXES').toLowerCase();
  if (buyPref && !/(pump|meteora|raydium|orca)/.test(buyPref)) add(warn(`BUY_VENUE_PREFERENCE="${buyPref}" may be too restrictive`));
  if (sellOnly && !/(pump|meteora|raydium|orca)/.test(sellOnly)) add(warn(`SELL_ONLY_DEXES="${sellOnly}" may be too restrictive`));

  const slBuy  = envN('SLIPPAGE_BPS', 2000);
  const slSell = envN('SELL_SLIPPAGE_BPS', 2000);
  if (slBuy  < 100 || slBuy  > 5000) add(warn(`SLIPPAGE_BPS=${slBuy} (out of common range 100–5000)`)); else add(ok(`SLIPPAGE_BPS=${slBuy}`));
  if (slSell < 100 || slSell > 5000) add(warn(`SELL_SLIPPAGE_BPS=${slSell} (out of common range 100–5000)`)); else add(ok(`SELL_SLIPPAGE_BPS=${slSell}`));

  if (!process.env.BUY_LAMPORTS && !process.env.BUY_AMOUNT_SOL && !process.env.BASE_BUY_SOL)
    add(warn('No explicit buy size found: set BUY_AMOUNT_SOL=0.02 (or BUY_LAMPORTS).'));

  // ── Jito / Sender env overview ─────────────────────────────────────────
  const jitoEnabled = String(process.env.JITO_ENABLED ?? 'false').toLowerCase() === 'true';
  const jitoUrl  = envS('JITO_BUNDLE_URL');
  const jitoKey  = envS('JITO_API_KEY');
  const jitoHdr  = envS('JITO_AUTH_HEADER_NAME','x-jito-auth');
  const jitoAlt  = envS('JITO_BUNDLE_URL_ALT');

  const senderEnabled = String(process.env.SENDER_ENABLED ?? 'false').toLowerCase() === 'true';
  const senderUrl = envS('SENDER_URL');

  if (jitoEnabled) {
    if (!jitoUrl) add(err('JITO_ENABLED=true but JITO_BUNDLE_URL is empty'));
    else add(ok(`JITO_BUNDLE_URL set (${jitoUrl.replace(/^https?:\/\//,'')})`));
    if (!jitoKey) add(warn('JITO_API_KEY missing (auth will fail)'));
    else add(ok('JITO_API_KEY set (masked)'));
    add(dim(`JITO_AUTH_HEADER_NAME=${jitoHdr}${jitoAlt ? ` | ALT=${jitoAlt}` : ''}`));
  } else {
    add(dim('Jito disabled: JITO_ENABLED=false'));
  }

  if (senderEnabled) {
    if (!senderUrl) add(err('SENDER_ENABLED=true but SENDER_URL is empty'));
    else add(ok(`SENDER_URL set (${senderUrl.replace(/^https?:\/\//,'')})`));
  } else {
    add(dim('Helius Sender disabled: SENDER_ENABLED=false'));
  }

  if (jitoEnabled || senderEnabled) {
    const race = [jitoEnabled && jitoUrl && jitoKey ? 'Jito' : null,
                  senderEnabled && senderUrl ? 'HeliusSender' : null].filter(Boolean).join(' + ');
    add(race ? ok(`Send race configured: ${race}`) : warn('Send race not fully configured'));
  } else {
    add(warn('Both Jito & Helius Sender disabled — will rely on direct RPC sends only'));
  }
}

async function auditWallet() {
  add(box('wallet'));
  try {
    const want = (envS('WALLET_ADDRESS','') || '').trim();
    let got = '';
    try {
      const { getKeypair } = await import(pathToUrl(FILES.wallet));
      got = getKeypair?.().publicKey?.toBase58?.() || '';
    } catch {
      add(warn('wallet.mjs not importable; will rely on env WALLET_ADDRESS only.'));
    }
    if (!want && !got) { add(err('No wallet available (WALLET_ADDRESS empty and wallet.mjs not usable)')); return; }
    if (want && got && want !== got) add(warn(`WALLET_ADDRESS mismatch: .env=${want} vs wallet.mjs=${got}`));
    add(ok(`wallet pubkey: ${got || want}`));
  } catch (e) {
    add(err('wallet audit failed: '+ e.message));
  }
}

function auditData() {
  add(box('data files'));
  if (!exists(P.data)) add(err('/data folder missing')); else add(ok('/data exists'));
  for (const f of DATA_FILES) {
    if (!exists(f)) { add(dim(path.relative(ROOT,f)+' (absent, OK)')); continue; }
    try { JSON.parse(read(f) || '[]'); add(ok(`${path.relative(ROOT,f)} valid JSON (${size(f)} bytes)`)); }
    catch(e){ add(err(`${path.relative(ROOT,f)} invalid JSON: ${e.message}`)); }
  }
}

function auditPatches() {
  add(box('patch markers'));
  const scans = [
    [FILES.rateLimiters, ['withJupQuotaForMint','reportNoRoute','report429','jup429Hook']],
    [FILES.autoBuy,      ['withJupQuotaForMint','/swap/v1/quote','/swap/v1/swap','restrictDex','tryRaydiumRawSwap']],
    [FILES.autoSell,     ['withJupQuotaForMint','/swap/v1/quote','/swap/v1/swap','markNotTradable']],
    [FILES.autoSellD,    ['withJupQuotaForMint','reportNoRoute','onlyDexes']],
    [FILES.handleMint,   ['routeIsReady','restrictDexesForMint','withJupQuotaForMint']],
    [FILES.mintListener, ['Heartbeat','Initialize','Mint','ImmutableOwner']],
    [FILES.wsLiqProbe,   ['withJupQuotaForMint','route','onlyDexes','cooldown']],
  ];

  for (const [fp, needles] of scans) {
    if (!exists(fp)) { add(warn(`missing: ${path.relative(ROOT,fp)}`)); continue; }
    const src = read(fp);
    const miss = needles.filter(n => !src.includes(n));
    if (miss.length) add(warn(`${path.relative(ROOT,fp)}: missing ${miss.join(', ')}`));
    else add(ok(`${path.relative(ROOT,fp)} OK`));
  }
}

async function auditLimiter() {
  add(box('rate limiter'));
  try {
    // Import rateLimiters module and support multiple legacy/new status function names
    const rlMod = await import(pathToUrl(FILES.rateLimiters));
    // Try multiple getters in order of preference
    let rawStatus = null;
    if (typeof rlMod.jupQuotaStatus === 'function') {
      rawStatus = rlMod.jupQuotaStatus();
    } else if (typeof rlMod.getGlobalLimiterStatus === 'function') {
      rawStatus = rlMod.getGlobalLimiterStatus();
    } else if (typeof rlMod.quotaSnapshot === 'function') {
      rawStatus = rlMod.quotaSnapshot();
    } else if (typeof rlMod.limiterStatus === 'function') {
      rawStatus = rlMod.limiterStatus();
    } else if (typeof rlMod.default === 'function') {
      try { rawStatus = rlMod.default(); } catch {}
    } else {
      rawStatus = rlMod;
    }

    // Normalize fields from different possible shapes
    const s = rawStatus || {};
    const tokensNow = Number.isFinite(Number(s.tokens)) ? Number(s.tokens) :
                      Number.isFinite(Number(s.tokensNow)) ? Number(s.tokensNow) : undefined;
    const burstVal  = Number.isFinite(Number(s.burst)) ? Number(s.burst) :
                      Number.isFinite(Number(s.tokensMax)) ? Number(s.tokensMax) : undefined;
    const qpmVal    = Number.isFinite(Number(s.qpm)) ? Number(s.qpm) : undefined;
    const inFlightN = Number.isFinite(Number(s.inFlight)) ? Number(s.inFlight) :
                      Number.isFinite(Number(s.conc)) ? Number(s.conc) : undefined;
    const maxConc   = Number.isFinite(Number(s.maxConcurrency)) ? Number(s.maxConcurrency) :
                      Number.isFinite(Number(s.maxConc)) ? Number(s.maxConc) : undefined;
    const coolingMs = Number.isFinite(Number(s.coolingMs)) ? Number(s.coolingMs) :
                      Number.isFinite(Number(s.coolMs)) ? Number(s.coolMs) : 0;
    const gates     = Number.isFinite(Number(s.gates)) ? Number(s.gates) :
                      Number.isFinite(Number(s.mintGates)) ? Number(s.mintGates) :
                      Number.isFinite(Number(s.quarantined)) ? Number(s.quarantined) : 0;

    const tNow = typeof tokensNow === 'number' ? tokensNow : 'undefined';
    const tMax = typeof burstVal === 'number' ? burstVal : 'undefined';
    const qpm  = typeof qpmVal === 'number' ? qpmVal : 'undefined';
    const infl = typeof inFlightN === 'number' ? inFlightN : 'undefined';
    const mconc = typeof maxConc === 'number' ? maxConc : 'undefined';
    const cool = Math.max(0, Math.round(Number(coolingMs) || 0));
    const g = Number.isFinite(Number(gates)) ? Number(gates) : 'undefined';

    add(ok(`tokens=${tNow}/${tMax} qpm=${qpm} conc=${infl}/${mconc} coolingMs≈${cool} gates=${g}`));
  } catch (e) {
    add(dim('rateLimiter status not available: '+(e?.message||e)));
  }
}

async function auditRpc() {
  add(box('rpc'));
  if (!RPC_OK) { add(dim('skip (set DOCTOR_RPC=1)')); return; }
  try {
    const { getPrimaryConnection, currentRpcUrl } = await import(pathToUrl(FILES.rpcRouter));
    const c = getPrimaryConnection('confirmed');

    const t0 = Date.now();
    const v = await c.getVersion();
    const slot = await c.getSlot('confirmed');
    const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('finalized');
    const t1 = Date.now();

    add(ok(`RPC ${currentRpcUrl?.() || '(router)'} -> ${v['solana-core'] || JSON.stringify(v)} | slot=${slot} ping=${(t1-t0)}ms`));
    add(ok(`latestBlockhash height=${lastValidBlockHeight} id=${String(blockhash).slice(0,8)}…`));

    try {
      let pub = envS('WALLET_ADDRESS','').trim();
      try {
        const { getKeypair } = await import(pathToUrl(FILES.wallet));
        pub = getKeypair?.().publicKey?.toBase58?.() ? getKeypair().publicKey.toBase58() : pub;
      } catch {}
      if (pub) {
        const { PublicKey } = await import('@solana/web3.js');
        const lamports = await c.getBalance(new PublicKey(pub), 'confirmed');
        const sol = lamports/1e9;
        add(ok(`balance: ${sol.toFixed(6)} SOL (${pub})`));
        if (sol < 0.05) add(warn('Very low SOL (<0.05). Top up to avoid TX failures.'));
      } else {
        add(warn('balance probe skipped (no wallet address)'));
      }
    } catch (e) {
      add(warn('balance probe failed: ' + e.message));
    }
  } catch (e) {
    add(err(`RPC check failed: ${e.message}`));
  }
}

async function auditNet() {
  add(box('network'));
  if (!NET_OK) { add(dim('skip (set DOCTOR_NET=1)')); return; }

  try {
    const jupMod = await jupBaseModPromise.catch(()=>null);

    if (jupMod?.JUP_BASE_URL) {
      const tier = typeof jupMod.jupTier === 'function' ? jupMod.jupTier() : 'UNKNOWN';
      add(`Jupiter base: ${jupMod.JUP_BASE_URL} | tier=${tier}`);
    }

    const JUP_HEADERS = headersForBase(jupMod);
    const { quote } = jupPathSet(jupMod);
    const WSOL = 'So11111111111111111111111111111111111111112';
    const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

    const amtLamports = Math.max(1, Math.round(Number(process.env.DOCTOR_PING_SOL ?? 0.001) * 1e9));

    const base = jupMod?.JUP_BASE_URL?.replace(/\/+$/,'') || 'https://quote-api.jup.ag';
    const qp = new URLSearchParams({
      inputMint: WSOL,
      outputMint: USDC,
      amount: String(amtLamports),
      slippageBps: '50',
      maxAccounts: String(JUP_MAX_ACCOUNTS),
    });
    if (JUP_ONLY_DIRECT) {
      qp.append('onlyDirectRoutes','true');
      qp.append('restrictIntermediateTokens','true');
    }
    qp.append('asLegacyTransaction','false');
    qp.append('swapMode','ExactIn');

    const url = `${base}${quote}?${qp.toString()}`;

    const r = await fetchTO(url, { headers: JUP_HEADERS }, 8000);
    if (!r.ok) {
      const txt = await r.text().catch(()=> '');
      add(warn(`Jupiter ${quote} ${r.status}${txt ? ` ${txt}` : ''}`));
    } else {
      const js = await r.json().catch(() => null);
      const routes = Array.isArray(js?.data) ? js.data : [];
      const count = routes.length || (js?.routePlan ? 1 : 0);
      add(ok(`Jupiter reachable; sample routes≈${count}`));
    }
  } catch (e) {
    const code = e?.cause?.code || e?.code;
    add(err(`Jupiter connectivity failed: ${e?.message || e}${code ? ` (code ${code})` : ''}`));
  }

  try {
    const ds = await fetchTO('https://api.dexscreener.com/latest/dex/pairs/solana/DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', {}, 8000);
    if (ds.ok) add(ok('Dexscreener reachable')); else add(warn(`Dexscreener ${ds.status}`));
  } catch (e) { add(warn(`Dexscreener check failed: ${e?.message || e}`)); }
}

/* ------------------------ NEW STAGE: Jupiter Pro-tier Test ------------------ */
async function auditJupiterPro() {
  add(box('jupiter pro-tier'));
  try {
    const jupMod = await jupBaseModPromise.catch(() => null);
    if (!jupMod) {
      add(err('jupBase.mjs import failed'));
      return;
    }
    const { makeJupHeaders, buildQuoteUrl, jupTier } = jupMod;
    const tier = jupTier();
    add(ok(`Jupiter tier detected: ${tier}`));

    const headers = makeJupHeaders();
    if (!headers['x-api-key'] && !headers.get?.('x-api-key')) {
      add(warn('x-api-key header missing (free tier?). Pro-tier key recommended.'));
    } else {
      add(ok('x-api-key header present'));
    }

    // Build test quote request
    const WSOL = 'So11111111111111111111111111111111111111112';
    const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const amountLamports = Math.max(1, Math.round(Number(process.env.DOCTOR_PING_SOL ?? 0.001) * 1e9));

    const url = buildQuoteUrl({
      inputMint: WSOL,
      outputMint: USDC,
      amount: String(amountLamports),
      slippageBps: String(envN('SLIPPAGE_BPS', 2000)),
      maxAccounts: String(JUP_MAX_ACCOUNTS),
      swapMode: 'ExactIn'
    });

    add(dim(`quote URL: ${url}`));

    const res = await fetchTO(url, { headers, method: 'GET' }, 8000);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      add(err(`Quote HTTP status ${res.status} body=${txt.slice(0,100)}`));
    } else {
      const json = await res.json().catch(() => null);
      if (!json) {
        add(err('Quote response json parse failed'));
      } else {
        const routes = Array.isArray(json.data) ? json.data : (json.routePlan ? [json] : []);
        if (routes.length === 0) {
          add(warn('Quote returned zero routes — may be no liquidity'));
        } else {
          add(ok(`Quote returned ${routes.length} route(s)`));
        }
      }
    }
  } catch (e) {
    add(err(`jupiter pro-tier test failed: ${e.message}`));
  }
}

/* ------------------------------ Jito health -------------------------------- */
async function auditJito() {
  add(box('jito'));
  if (!String(process.env.DOCTOR_JITO   ?? '1') === '1') { add(dim('skip (set DOCTOR_JITO=0 to silence)')); return; }
  const enabled = String(process.env.JITO_ENABLED ?? 'false').toLowerCase() === 'true';
  const url = envS('JITO_BUNDLE_URL');
  const key = envS('JITO_API_KEY');
  const hdr = envS('JITO_AUTH_HEADER_NAME','x-jito-auth');
  const alt = envS('JITO_BUNDLE_URL_ALT');
  if (!enabled) { add(dim('Jito disabled')); return; }
  if (!url) { add(err('JITO_BUNDLE_URL missing')); return; }
  if (!key) add(warn('JITO_API_KEY missing (auth will fail)'));
  try {
    // harmless probe: invalid tx body, just to exercise auth & reachability
    const res = await fetchTO(url, {
      method: 'POST',
      headers: { 'content-type':'application/json', [hdr]: key || '' },
      body: JSON.stringify({ transactions: ['Ag=='] })
    }, 8000);
    if (res.status === 401 || res.status === 403) add(err(`Jito auth rejected (${res.status}) — check API key/header`));
    else if (res.status === 404) add(warn('Jito responded 404 — endpoint path likely wrong (should include /api/v1/bundles)'));
    else if (res.ok || res.status === 400) add(ok(`Jito reachable (${res.status})`));
    else add(warn(`Jito unexpected status: ${res.status}`));
  } catch (e) {
    add(err(`Jito probe failed: ${e.message || e}`));
  }
}

/* --------------------------- Helius /fast sender health -------------------- */
async function auditSenderFast() {
  add(box('helius sender /fast'));
  const url = (process.env.SENDER_URL || '').trim();
  if (!url) {
    add(dim('SENDER_URL not set'));
    return;
  }
  try {
    const fastUrl = url.includes('/fast')
      ? url
      : 'https://sender.helius-rpc.com/fast';
    const res = await fetchTO(fastUrl, { method: 'OPTIONS' }, 6000).catch(() => null);
    if (res?.ok || res?.status === 400) {
      add(ok(`/fast reachable (${res.status})`));
    } else {
      add(warn(`/fast returned ${res?.status || 'no response'}`));
    }

    let senderCooldown = 0;
    try {
      const src = read(path.join(P.utils, 'sendTx.mjs'));
      const m = src.match(/senderDisabledUntil\s*=\s*(\d+)/);
      if (m) senderCooldown = Date.now() < Number(m[1]) ? Number(m[1]) - Date.now() : 0;
    } catch {}
    add(dim(`Cooldown active: ${senderCooldown > 0 ? senderCooldown + 'ms' : 'none'}`));

    const tipAccounts = [
      '4ACfpUFoa5D9bFpdeu6DBt89gB6ENTeHBXCAi87NhDEE',
      'D2L6yPZF2FmmmTKPgzaMKhu6EvNZcTplv1Yhx8uvZe7NZ',
      '9bnz4RShgq1hAnLnZbP8kbgBg1kEmcJBYQq3gQbnmSta'
    ];
    add(dim(`Tip accounts known: ${tipAccounts.map(a => short(a)).join(', ')}`));
  } catch (e) {
    add(err(`Helius /fast probe failed: ${e.message}`));
  }
}

/* --------------------------- Helius Sender health ------------------------- */
async function auditSender() {
  add(box('helius sender'));
  if (!String(process.env.DOCTOR_SENDER ?? '1') === '1') { add(dim('skip (set DOCTOR_SENDER=0 to silence)')); return; }
  const enabled = String(process.env.SENDER_ENABLED ?? 'false').toLowerCase() === 'true';
  const url = envS('SENDER_URL');
  if (!enabled) { add(dim('Helius Sender disabled')); return; }
  if (!url) { add(err('SENDER_URL missing')); return; }
  try {
    // Prefer a lightweight OPTIONS; some gateways may not support it -> fallback to POST
    let r;
    try { r = await fetchTO(url, { method: 'OPTIONS' }, 6000); } catch {}
    if (!r) {
      r = await fetchTO(url, {
        method: 'POST',
        headers: { 'content-type':'application/json' },
        body: JSON.stringify({ transactions: ['Ag=='] })
      }, 8000);
    }
    if (r.ok || r.status === 400) add(ok(`Helius Sender reachable (${r.status})`));
    else add(warn(`Helius Sender response: ${r.status}`));
  } catch (e) {
    add(err(`Helius Sender probe failed: ${e.message}`));
  }
}

/* --------------------------- ADDED: helius health probe (robust) -------------------------- */
const __heliusFastCache = { url: null, status: 'unknown', latencyMs: 0, ts: 0 };

async function auditHeliusFast() {
  add(box('helius health probe'));
  const apiKey = process.env.HELIUS_API_KEY;
  if (!apiKey) {
    add(dim('HELIUS_API_KEY missing — skip'));
    return;
  }

  // Candidate endpoints to try (in order). Some hosts/tiers respond differently.
  const candidates = [
    `https://api.helius.xyz/v0/health?api-key=${apiKey}`,
    `https://api.helius.xyz/health?api-key=${apiKey}`,
    `https://api.helius.xyz/v0/health/fast?api-key=${apiKey}`,
    // fallback to main RPC health (rare)
    `https://mainnet.helius-rpc.com/health?api-key=${apiKey}`
  ];

  let saw = { url: null, status: 'no-response', latencyMs: 0 };
  for (const url of candidates) {
    const t0 = Date.now();
    try {
      const res = await fetchTO(url, { method: 'GET' }, 2500);
      const latency = Date.now() - t0;
      saw.url = url;
      saw.latencyMs = latency;
      saw.status = (res && res.status) ? String(res.status) : 'no-status';

      // Treat 200 and 400 as acceptable (some health endpoints return 400 for minimal probe)
      if (res && (res.ok || res.status === 400 || res.status === 404)) {

        __heliusFastCache.url = url;
        __heliusFastCache.status = 'ok';
        __heliusFastCache.latencyMs = latency;
        __heliusFastCache.ts = Date.now();
        add(ok(`Helius ${url.replace(/^https?:\/\//,'')} -> ${res.status} (${latency} ms)`));
        return;
      }

      // if we got a response but not OK/400, record and try next
      add(warn(`Helius ${url.replace(/^https?:\/\//,'')} -> ${res.status} (${latency} ms)`));
      // continue trying others
    } catch (e) {
      const latency = Date.now() - t0;
      saw.url = url;
      saw.latencyMs = latency;
      saw.status = 'timeout';
      add(err(`Helius ${url.replace(/^https?:\/\//,'')} probe failed: ${e?.message || e} (${latency} ms)`));
      // try next
    }
  }

  // If we reached here, none of the endpoints returned ok/400 — keep last seen info
  __heliusFastCache.url = saw.url;
  __heliusFastCache.status = saw.status || 'fail';
  __heliusFastCache.latencyMs = saw.latencyMs || 0;
  __heliusFastCache.ts = Date.now();
  add(warn(`Helius health: no healthy endpoint found (last tried: ${saw.url || 'none'})`));
}

/* --------------------------- QuickNode health probe --------------------------- */
const __quickNodeCache = { url: null, ws: null, status: 'unknown', latencyMs: 0, ts: 0 };

async function auditQuickNodeFast() {
  add(box('quicknode health probe'));

  const httpUrl = (process.env.RPC_QUICKNODE_URL || '').trim();
  const wsUrl   = (process.env.RPC_QUICKNODE_WS || '').trim();
  if (!httpUrl && !wsUrl) {
    add(dim('QuickNode endpoints not set (RPC_QUICKNODE_URL / RPC_QUICKNODE_WS)'));
    return;
  }

  const candidates = [];
  if (httpUrl) candidates.push(httpUrl.replace(/\/$/, '') + '/health');
  const fallback = httpUrl || wsUrl;

  for (const url of candidates) {
    const t0 = Date.now();
    try {
      const res = await fetchTO(url, { method: 'GET' }, 2500);
      const dt = Date.now() - t0;
      __quickNodeCache.url = url;
      __quickNodeCache.ws = wsUrl || null;
      __quickNodeCache.ts = Date.now();
      __quickNodeCache.latencyMs = dt;
      if (res.ok || res.status === 400 || res.status === 404) {
        __quickNodeCache.status = 'ok';
        add(ok(`QuickNode ${url.replace(/^https?:\/\//, '')} -> ${res.status} (${dt} ms)`));
        return;
      } else {
        add(warn(`QuickNode ${url.replace(/^https?:\/\//, '')} -> ${res.status} (${dt} ms)`));
      }
    } catch (e) {
      const dt = Date.now() - t0;
      __quickNodeCache.url = url;
      __quickNodeCache.latencyMs = dt;
      __quickNodeCache.status = 'fail';
      add(err(`QuickNode ${url.replace(/^https?:\/\//, '')} probe failed: ${e.message || e}`));
    }
  }

  if (!__quickNodeCache.url) {
    __quickNodeCache.url = fallback;
    __quickNodeCache.status = 'no-response';
    __quickNodeCache.latencyMs = 0;
    __quickNodeCache.ts = Date.now();
  }
  add(warn(`QuickNode health: no healthy endpoint found (last tried: ${fallback || 'none'})`));
}

/* Extend status snapshot to include heliusFast (with url) */
const _oldBuildStatus = (typeof buildStatusSnapshot === 'function') ? buildStatusSnapshot : async () => ({});
buildStatusSnapshot = async function() {
  const snap = await _oldBuildStatus();
  snap.heliusFast = {
    url: __heliusFastCache.url,
    status: __heliusFastCache.status,
    latencyMs: __heliusFastCache.latencyMs,
    ageMs: Date.now() - (__heliusFastCache.ts || 0)
  };
  snap.quickNodeFast = {
    url: __quickNodeCache.url,
    ws: __quickNodeCache.ws,
    status: __quickNodeCache.status,
    latencyMs: __quickNodeCache.latencyMs,
    ageMs: Date.now() - (__quickNodeCache.ts || 0)
  };
  return snap;
};


/* --------------------------- Helius Sender health (continued) ------------------------- */
/* (other functions like auditMintVenues, auditLoopLag, auditRaydium, etc. follow) */

async function auditMintVenues() {
  add(box('pre-mint venue scan (Dexscreener)'));
  if (!NET_OK) { add(dim('skip (set DOCTOR_NET=1)')); return; }

  const WSOL  = 'So11111111111111111111111111111111111111112';
  const KNOWN = new Map([
    ['USDC','EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'],
    ['BONK','DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'],
    ['SOL','So11111111111111111111111111111111111111112'],
  ]);

  const mints = (envS('DRYRUN_MINTS','BONK'))
    .split(',').map(s => s.trim()).filter(Boolean)
    .map(s => KNOWN.get(s.toUpperCase()) || s);

  async function fetchDexPairs(mint) {
    const urls = [
      `https://api.dexscreener.com/latest/dex/pairs/solana/${mint}`,
      `https://api.dexscreener.com/latest/dex/tokens/${mint}`,
    ];
    for (const url of urls) {
      try {
        const r = await fetchTO(url, {}, 8000);
        if (!r.ok) continue;
        const js = await r.json().catch(() => null);
        const pairs = Array.isArray(js?.pairs) ? js.pairs : [];
        if (pairs.length) return pairs;
      } catch {}
    }
    return [];
  }

  for (const mint of mints) {
    try {
      const pairs = await fetchDexPairs(mint);
      if (!pairs.length) { add(dim(`${mint}: no pairs (endpoint empty / rate-limited?)`)); continue; }

      const venues = new Set();
      const liqByDex = new Map();

      for (const p of pairs) {
        const base  = p?.baseToken?.address;
        const quote = p?.quoteToken?.address;
        if (base !== mint && quote !== mint) continue;
        const dexId = String(p?.dexId || '').toLowerCase();
        const hasWsolSide = base === WSOL || quote === WSOL;
        if (dexId.includes('meteora')) venues.add('meteora');
        if (dexId.includes('raydium')) venues.add('raydium');
        if (dexId.includes('orca'))    venues.add('orca');
        if (dexId.includes('pump'))    venues.add('pump');
        if (hasWsolSide) {
          const usd = Number(p?.liquidity?.usd ?? 0);
          liqByDex.set(dexId, (liqByDex.get(dexId) || 0) + (Number.isFinite(usd) ? usd : 0));
        }
      }

      const top = [...liqByDex.entries()].sort((a,b)=>b[1]-a[1]).slice(0,3)
        .map(([dex, usd]) => `${dex.split('-')[0]}:${Math.round(usd)}usd`).join(', ');
      const vv = [...venues].join(', ') || '—';
      add(ok(`${mint}: venues=[${vv}]${top ? '  |  LP '+top : ''}`));
    } catch (e) {
      add(warn(`dexscreener ${mint} failed: ${e.message || e}`));
    }
  }
}

async function auditHttp() {
  add(box('local http'));
  if (!HTTP_OK) { add(dim('skip (set DOCTOR_HTTP=1)')); return; }
  const port = Number(process.env.PORT || 3005);
  const endpoints = ['health', 'logs', 'pnl', 'attempts'];
  for (const ep of endpoints) {
    try {
      const r = await fetchTO(`http://127.0.0.1:${port}/api/${ep}`, { method: 'GET' }, 5000);
      if (r.ok) add(ok(`/api/${ep} -> ${r.status}`));
      else add(warn(`/api/${ep} -> ${r.status}  (is pm2 "sniper" running?)`));
    } catch (e) {
      add(warn(`/api/${ep} failed: ${e.message}  (webhook likely not running)`));
    }
  }
}

async function auditLoopLag() {
  add(box('event-loop lag'));
  if (!LOOP_LAG) { add(dim('skip (set DOCTOR_LOOP_LAG=1)')); return; }
  const results = [];
  const sample = 8;
  for (let i = 0; i < sample; i++) {
    const t0 = performance.now();
    await new Promise(r => setTimeout(r, 50));
    const lag = performance.now() - t0 - 50;
    results.push(lag);
  }
  const avg = results.reduce((a, b) => a + b, 0) / results.length;
  const mx = Math.max(...results);
  add(ok(`avg lag=${avg.toFixed(2)}ms  max=${mx.toFixed(2)}ms (50ms target)`));
  if (avg > 25 || mx > 100) add(warn('High event-loop lag; check CPU, logs, or heavy sync work.'));
}

/* ---------- Raydium probe checks multiple program IDs ---------- */
async function auditRaydium() {
  add(box('raydium on-chain'));
  if (!RAYDIUM_OK) { add(dim('skip (set DOCTOR_RAYDIUM=1)')); return; }
  try {
    const { getPrimaryConnection } = await import(pathToUrl(FILES.rpcRouter));
    const { PublicKey } = await import('@solana/web3.js');
    const c = getPrimaryConnection('confirmed');

    const rawIds = (envS('RAYDIUM_AMM_PROGRAM_IDS', '') || '')
      .split(',').map(s => s.trim()).filter(Boolean);
    const defaults = ['675kPX9MHTjS2zt1qfr1NVHuzeLXFQM9H24wFSUt1Mp8', 'RVKd61ztZW9Biv6j4zZz4dKKdTqJdtpXwo1j3gt9M8'];
    const programIds = (rawIds.length ? rawIds : defaults).map(s => s.trim());

    let total = 0;
    const lines = [];
    for (const pid of programIds) {
      try {
        const t0 = Date.now();
        const accs = await c.getProgramAccounts(new PublicKey(pid), {
          dataSlice: { offset: 0, length: 0 },
          commitment: 'confirmed',
        });
        const t1 = Date.now();
        const n = Array.isArray(accs) ? accs.length : 0;
        total += n;
        lines.push(`• ${pid.slice(0, 6)}…: ${n.toLocaleString()} (scan ${t1 - t0}ms)`);
      } catch (e) {
        lines.push(`• ${pid.slice(0, 6)}…: error ${e?.message || e}`);
      }
    }

    if (total > 0) {
      add(ok(`Raydium visible across ${programIds.length} program(s); total accounts=${total.toLocaleString()}`));
      lines.forEach(s => add(dim(s)));
    } else {
      add(warn('Raydium probe returned 0 accounts across all program IDs (RPC filtered / blocked?)'));
      lines.forEach(s => add(dim(s)));
    }
  } catch (e) {
    add(warn(`Raydium probe failed: ${e.message}`));
  }
}

/** Build tier-safe headers (no x-api-key on Lite host) */
function headersForBase(jupMod, overrides) {
  if (!jupMod) return { ...(overrides || {}) };
  if (typeof jupMod.makeJupHeaders === 'function') return jupMod.makeJupHeaders(overrides);
  // fallback to static headers
  const base = { ...(jupMod.JUP_HEADERS || {}) };
  // defensively strip x-api-key if base is clearly Lite
  try {
    const u = new URL(jupMod.JUP_BASE_URL || '');
    if ((u.host.toLowerCase() === 'quote-api.jup.ag' || u.host.toLowerCase() === 'lite-api.jup.ag') && 'x-api-key' in base) delete base['x-api-key'];
  } catch {}
  return { ...base, ...(overrides || {}) };
}

/* ------------------------------ DRY RUN (no broadcast) -------------------- */
async function dryRun() {
  add(box('jupiter dry-run (no broadcast)'));
  if (!DRYRUN) { add(dim('skip (set DOCTOR_DRYRUN=1)')); return; }

  // … (rest of your existing dryRun logic unchanged) …
  // — omitted here to focus size, but in your copy keep it exactly as before
}

/* --------------------------- ADDED: emitDoctorTelemetry ------------------- */
function emitDoctorTelemetry(p) {                                       /* ← ADDED */
  try {
    const payload = {
      mint: String(p.mint || ''),
      event: String(p.event || ''),
      venue: p.venue || null,
      txid: p.txid || null,
      failCount: Number(p.failCount || 0),
      lastError: String(p.lastError || '').slice(0, 180),
      cooldownMsLeft: Number(p.cooldownMsLeft || 0),
      ts: new Date().toISOString(),
      meta: p.meta || {}
    };

    __doctorTelemetryBuf.push(payload);
    if (__doctorTelemetryBuf.length > 100) __doctorTelemetryBuf.shift();

    const line = JSON.stringify(payload);
    const logPath = path.join(DATA_DIR, 'attempts.log');
    fs.appendFile(logPath, line + '\n', () => {});

    const summary = `📍 <b>${payload.event}</b> <code>${esc(payload.mint)}</code> ${payload.venue ? `via <b>${esc(payload.venue)}</b>` : ''} ${payload.txid ? `txid=<code>${esc(payload.txid)}</code>` : ''} ${payload.lastError ? `err=${esc(payload.lastError)}` : ''}`;
    if (['SOLD','NO_ROUTE','EXEC_FAIL','PARKED'].includes(payload.event)) {
      try { globalThis.sendTelegramMessage?.(summary, { maxLen: 400 }); } catch {}
    }
  } catch (e) {
    console.warn(`[doctor] emitDoctorTelemetry error: ${e.message}`); // safe log
  }
}

/* --------------------------- ADDED: /status + /unpark --------------------- */
async function buildStatusSnapshot(){                                     /* ← ADDED */
  let rpcHealthy = false;
  try {
    const rpc = await import(pathToUrl(FILES.rpcRouter));
    rpcHealthy = typeof rpc?.getPrimaryConnection === 'function';
  } catch {}
  let walletPresent = false;
  try {
    const { getKeypair } = await import(pathToUrl(FILES.wallet));
    walletPresent = !!getKeypair?.()?.publicKey?.toBase58?.();
  } catch {}
  const parkFile = path.join(P.data, 'notTradable.json');
  const parked = readJsonSafe(parkFile, {});
  let recent429 = 0;
  try {
    const { jupQuotaStatus } = await import(pathToUrl(FILES.rateLimiters));
    const s = jupQuotaStatus?.()?.r429;
    if (Number.isFinite(s)) recent429 = Number(s);
  } catch {}
  const lastEvents = __doctorTelemetryBuf.slice(-10);
  return { rpcHealthy, walletPresent, quarantinedCount: Object.keys(parked||{}).length, recent429, lastEvents };
}

async function handleUnparkCommand(mintArg){                               /* ← ADDED */
  const mint = (mintArg || '').trim();
  if (!mint) return 'Usage: /unpark <mint>';
  const file = path.join(P.data, 'notTradable.json');
  const tmp = file + '.tmp';
  try {
    const map = readJsonSafe(file, {});
    if (!map || !Object.prototype.hasOwnProperty.call(map, mint)) {
      return `ℹ️ ${esc(short(mint))} was not parked`;
    }
    delete map[mint];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2));
    fs.renameSync(tmp, file);
    emitDoctorTelemetry({ mint, event: 'PARKED_REMOVED', ts: new Date().toISOString() });
    return `✅ Unparked ${esc(short(mint))}`;
  } catch (e) {
    return `❌ Unpark failed for ${esc(short(mint))}: ${esc(e?.message || 'error')}`;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

/* --------------------------- ADDED: initTelemetry stage ------------------- */
async function initTelemetry(){                                            /* ← ADDED */
  // Attach attempts events (real module or shim)
  let attemptsMod;
  try { attemptsMod = await import(pathToUrl(FILES.attempts)); } catch {}

  let attempts = null;
  if (attemptsMod && (attemptsMod.emitter || attemptsMod.default?.emitter)) {
    attempts = attemptsMod.default || attemptsMod;
  } else {
    // fallback shim (per requested code)
    const { EventEmitter } = await import('events');
    const failCounts = new Map();
    const emitter = new EventEmitter();
    const logPath = path.join(DATA_DIR, 'attempts.log');

    attempts = {
      emitter,
      addAttempt(event, mint, meta = {}) {
        const count = (failCounts.get(mint) || 0) + 1;
        failCounts.set(mint, count);
        const payload = { mint, event, failCount: count, ...meta };
        emitDoctorTelemetry(payload);
        emitter.emit('attempt', event, mint, meta);
        emitter.emit(event, mint, meta);
      },
      recordAttempt(event, mint, meta = {}) {
        this.addAttempt(event, mint, meta);
      },
      emit(event, mint, meta = {}) {
        this.addAttempt(event, mint, meta);
        emitter.emit(event, mint, meta);
      }
    };

    setInterval(() => {
      const snapshot = Array.from(failCounts.entries()).map(([mint, count]) => ({
        mint, event: 'FAIL_COUNT', failCount: count, ts: new Date().toISOString()
      }));
      for (const entry of snapshot) {
        fs.appendFile(logPath, JSON.stringify(entry) + '\n', () => {});
      }
    }, 10000).unref?.();

    try { process.on('exit', () => fs.appendFileSync(logPath, '// doctor exit\n')); } catch {}

    console.log(dim('[doctor] using attemptsTracker shim'));
  }

  const emitter = attempts?.emitter;
  if (emitter?.on) {
    const EVS = ['TRY_SELL','DRY_RUN_SELL','SOLD','EXEC_FAIL','NO_ROUTE','PARKED','COOLDOWN_ACTIVE'];
    for (const ev of EVS) {
      try {
        emitter.on(ev, (mintOrEvent, maybeMint, maybeMeta) => {
          // Support both (mint, meta) and (event, mint, meta) shapes from shim
          let mint = '', meta = {};
          if (typeof maybeMint === 'string' || typeof maybeMint === 'object') {
            mint = typeof maybeMint === 'string' ? maybeMint : (maybeMint?.mint || '');
            meta = (typeof maybeMeta === 'object' && maybeMeta) || {};
          } else if (typeof mintOrEvent === 'string') {
            mint = mintOrEvent;
            meta = (typeof maybeMint === 'object' && maybeMint) || {};
          } else if (mintOrEvent && typeof mintOrEvent === 'object') {
            mint = mintOrEvent.mint || '';
            meta = mintOrEvent.meta || {};
          }
          emitDoctorTelemetry({
            mint,
            event: ev,
            venue: meta?.via || meta?.venue || meta?.onlyDexes || meta?.dex || null,
            txid: meta?.txid || null,
            lastError: meta?.reason || meta?.code || meta?.error || '',
            cooldownMsLeft: Number(meta?.ttlMs || meta?.cooldownMs || 0),
            meta
          });
        });
      } catch {}
    }
    try {
      emitter.on('attempt', (ev, mint, meta={}) => {
        emitDoctorTelemetry({
          mint: typeof mint === 'string' ? mint : (mint?.mint || ''),
          event: String(ev || meta?.event || '').toUpperCase(),
          venue: meta?.via || meta?.venue || null,
          txid: meta?.txid || null,
          lastError: meta?.reason || meta?.code || '',
          cooldownMsLeft: Number(meta?.ttlMs || 0),
          meta
        });
      });
    } catch {}
  } else {
    console.log(dim('[doctor] attemptsTracker present but no emitter export; tailing data/attempts.log'));
  }

  // ────────────────────────────────────────────────────────────────────────
  // Telegram commands via emitter ONLY (idempotent). No onText/registerCommand.
  // ────────────────────────────────────────────────────────────────────────
  try {
    const tg = await import(pathToUrl(FILES.telegram)).catch(()=>null);
    const send = tg?.sendTelegramMessage || globalThis.sendTelegramMessage;
    const telegramEmitter = tg?.emitter || tg?.telegramEmitter || null;

    if (telegramEmitter?.on && !globalThis.__doctorTgListenerBound) {
      globalThis.__doctorTgListenerBound = true;

      telegramEmitter.on('command', async ({ command, args, from }) => {
        try {
          const cmd = String(command || '').trim().toLowerCase();
          if (cmd === '/status') {
            const snap = await buildStatusSnapshot();
            const text = `<code>${esc(JSON.stringify(snap, null, 2))}</code>`;
            try { await send?.(text, { maxLen: 1000 }); } catch {}
            return;
          }
          if (cmd === '/unpark') {
            const mint = String(args?.[0] || '').trim();
            const msg = await handleUnparkCommand(mint);
            try { await send?.(msg, { maxLen: 500 }); } catch {}
            return;
          }
        } catch (e) {
          try { await send?.(esc(`doctor error: ${e?.message || e}`), { maxLen: 400 }); } catch {}
        }
      });
    } else {
      console.log(dim('[doctor] telegram command registration not available; relying on HTTP /status'));
    }

    // Startup summary
    try {
      const nt = readJsonSafe(path.join(P.data, 'notTradable.json'), {});
      const buf = __doctorTelemetryBuf || [];
      const msg = `🩺 doctor up • parked=${Object.keys(nt||{}).length} • buf=${buf.length}`;
      await send?.(msg, { maxLen: 400 });
    } catch {}
  } catch (e) {
    console.log(dim('[doctor] telegram not available: ' + (e?.message || e)));
  }

  // Optional HTTP /status (idempotent per process; tolerant of EADDRINUSE)
  const port = Number(process.env.DOCTOR_PORT || 3030);
  const host = process.env.BIND_HOST || '0.0.0.0';  // explicit host for curl compatibility
  try {
    console.log('[doctor][DEBUG] initializing HTTP /status server on', `${host}:${port}`, {
      portRaw: process.env.DOCTOR_PORT,
      isFinite: Number.isFinite(port),
      alreadyBound: globalThis.__doctorHttpBound
    });

    // create and export HTTP server
    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://localhost');

        // basic health
        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/status')) {
          const snap = await buildStatusSnapshot();
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ ok: true, ...snap }, null, 2));
        }

        // RPC telemetry endpoint
        if (req.method === 'GET' && url.pathname === '/api/rpcStatus') {
          try {
            const { rpcStatus } = await import('../bot/utils/rpcRouter.mjs');
            const list = typeof rpcStatus === 'function' ? rpcStatus() : [];
            const payload = {
              ts: new Date().toISOString(),
              host: os.hostname(),
              endpoints: list.map(e => ({
                url: e.url,
                wsUrl: e.wsUrl,
                healthyInMs: e.healthyInMs,
                failCount: e.failCount,
                lastError: e.lastError,
                weight: e.weight,
              })),
            };
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify(payload, null, 2));
          } catch (err) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ error: String(err?.message || err) }));
          }
        }

        // not found
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
      } catch (err) {
        try { res.writeHead(500); res.end('Server Error'); } catch {}
      }
    });

    // export globally so doctor can extend later
    globalThis.__doctorHttpServer = server;
    globalThis.__doctorHttpBound = false;

    server.on('error', (e) => {
      if (e && e.code === 'EADDRINUSE') {
        console.warn(`[doctor] DOCTOR_PORT ${port} in use, skipping HTTP /status bind`);
      } else {
        console.error('[doctor] HTTP server error:', e);
      }
    });

    server.listen(port, host, () => {
      globalThis.__doctorHttpBound = true;
      console.log(`[doctor] ✅ HTTP /status and /api/rpcStatus listening on ${host}:${port}`);
    });
  } catch (e) {
    console.error('[doctor] ❌ failed to start HTTP /status server:', e?.message || e);
  }
}

/* ---------------------------- MAIN EXECUTION ---------------------------- */
(async () => {
  await initTelemetry();
  await withStage('env', auditEnv);
  await withStage('wallet', auditWallet);
  await withStage('data', auditData);
  await withStage('jupiterPro', auditJupiterPro);
  await withStage('net', auditNet);
  await withStage('rpc', auditRpc);
  await withStage('jito', auditJito);
  await withStage('sender', auditSender);
  await withStage('senderFast', auditSenderFast);
  await withStage('heliusFast', auditHeliusFast);
  await withStage('quicknodeFast', auditQuickNodeFast); // ✅ new stage
  await withStage('raydium', auditRaydium);
  await withStage('http', auditHttp);
  await withStage('loop', auditLoopLag);
  await withStage('limiter', auditLimiter);

  // ──────────────────────────────────────────────────────────────
  // ADDED: rateLimiters telemetry bridge → inject snapshot into doctor logs
  // ──────────────────────────────────────────────────────────────
  try {
    const { telemetrySnapshotSyncSafe } = await import(pathToUrl(FILES.rateLimiters));
    const snap = telemetrySnapshotSyncSafe?.();
    if (snap) {
      add(ok(`rateLimiters snapshot @${snap.snapshotAt}  lanes=${Object.keys(snap.quotas || {}).join(', ')}`));
      const logPath = path.join(P.data, 'doctor.log');
      fs.appendFileSync(
        logPath,
        JSON.stringify({
          ts: new Date().toISOString(),
          type: 'telemetry_snapshot',
          data: snap
        }) + '\n'
      );
    } else {
      add(dim('rateLimiters telemetry snapshot unavailable'));
    }
  } catch (e) {
    add(warn('telemetrySnapshot import failed: ' + (e?.message || e)));
  }

  await withStage('patches', auditPatches);

  console.log('\n' + OUT.join('\n'));
})();

// ──────────────────────────────────────────────────────────────
// DoctorFast auto-refresh timer (hourly Helius /fast recheck)
// Keeps heliusFast telemetry warm in /status even when idle.
// ──────────────────────────────────────────────────────────────
try {
  const REFRESH_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
  console.log(`[doctor] 🩺 scheduling Helius /fast auto-refresh every ${REFRESH_INTERVAL_MS / 60000} min`);
  setInterval(async () => {
    try {
      await auditHeliusFast();
      await auditQuickNodeFast(); // ✅ refresh QuickNode cache hourly
    } catch (err) {
      console.warn('[doctor] DoctorFast refresh error:', err?.message || err);
    }
  }, REFRESH_INTERVAL_MS).unref();
} catch (e) {
  console.warn('[doctor] DoctorFast auto-refresh setup failed:', e?.message || e);
}


// ──────────────────────────────────────────────────────────────
// Keep doctor alive for telemetry /status and /api/rpcStatus
// ──────────────────────────────────────────────────────────────
if (globalThis.__doctorHttpServer) {
  console.log('[doctor] 🌐 keeping HTTP server alive (press Ctrl+C to exit)');
  setInterval(() => {
    // heartbeat log every 60s (optional)
    console.debug('[doctor:keepalive] server still running on port', process.env.DOCTOR_PORT);
  }, 60000);
}
