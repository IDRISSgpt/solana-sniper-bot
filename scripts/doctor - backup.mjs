// File: scripts/doctor.mjs
// Bird's-eye diagnostics for buy/sell health. SAFE: never trades/broadcasts.
// Run:
//   node scripts/doctor.mjs               # .env auto-loaded
//   DOCTOR_NET=1 DOCTOR_RPC=1 node scripts/doctor.mjs
//
// Optional flags (set to "1"):
//   DOCTOR_NET, DOCTOR_RPC, DOCTOR_TG, DOCTOR_DRYRUN, DOCTOR_WRITE, DOCTOR_STRICT
//   DOCTOR_WATCH_SEC, DOCTOR_HTTP, DOCTOR_RAYDIUM, DOCTOR_CAL_QPM, DOCTOR_LOOP_LAG, DOCTOR_SCAN
//   DOCTOR_FETCH_TIMEOUT_MS=6000
//   DOCTOR_DRYRUN_BUDGET_MS=15000        # max time spent inside dryRun()
//   DOCTOR_DRYRUN_MAX_COMBOS=4           # max (mint×venue) combos to try
//   DOCTOR_SCAN_MAX_FILE_BYTES=1200000   # skip very large files during source scan
//
// Scopes:
//   DRYRUN_VENUES=pump,meteora,raydium,any
//   DRYRUN_MINTS=USDC,BONK (or mints)
//   JUP_API_KEY=...

import fs from 'fs';
import path from 'path';
import os from 'os';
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
  await safeImport('../bot/utils/env.mjs', 'env.mjs');
})();

// Lazy Jupiter base (used by auditNet & dryRun)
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
  wsLiqProbe:   path.join(P.listeners, 'wsLiqProbe.mjs'),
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
    // quote-api.jup.ag → v6; anything else (api.jup.ag, api.jup.ag/ultra, lite-api.jup.ag) → /swap/v1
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

/** Parse .env and report duplicates & presence. */
function parseDotEnvKeys(envPath) {
  if (!exists(envPath)) return { keys: new Set(), dupes: [] };
  const text = read(envPath);
  const map = new Map();
  const dupes = [];
  const RX = /^([A-Z0-9_]+)\s*=/gm;
  let m;
  while ((m = RX.exec(text))) {
    const k = m[1];
    const n = (map.get(k) || 0) + 1;
    map.set(k, n);
    if (n === 2) dupes.push(k); // record once
  }
  return { keys: new Set(map.keys()), dupes };
}

function auditFileScan() {
  add(box('source scan'));
  if (!FILE_SCAN_OK) { add(dim('skip (set DOCTOR_SCAN=1)')); return; }

  const files = listSourceFilesForScan();
  if (!files.length) { add(warn('no source files found under bot/ or scripts/')); return; }
  add(ok(`files scanned: ${files.length}`));

  const { envUse, hits, ttls } = scanFilesForEnvAndPatterns(files);

  // .env presence + duplicates
  const envPath = path.join(ROOT, '.env');
  const { keys: envKeysInFile, dupes } = parseDotEnvKeys(envPath);

  const usedKeys = new Set([...envUse.keys()]);
  const missingInEnv = [...usedKeys].filter(k => !envKeysInFile.has(k)).sort();
  const unusedInCode = [...envKeysInFile].filter(k => !usedKeys.has(k)).sort();

  if (dupes.length) {
    add(warn(`duplicate keys in .env: ${dupes.length}`));
    dupes.slice(0, 24).forEach(k => add(`  - ${k}`));
    if (dupes.length > 24) add(dim(`  … and ${dupes.length-24} more`));
  } else {
    add(ok('no duplicate keys in .env'));
  }

  if (missingInEnv.length) {
    add(warn(`env keys used in code but NOT defined in .env: ${missingInEnv.length}`));
    missingInEnv.slice(0, 24).forEach(k => {
      const loc = (envUse.get(k)||[])[0];
      add(`  - ${k} @ ${path.relative(ROOT, loc.file)}:${loc.line}`);
    });
    if (missingInEnv.length > 24) add(dim(`  … and ${missingInEnv.length-24} more`));
  } else {
    add(ok('all referenced env keys exist in .env (or no process.env usages found)'));
  }

  if (unusedInCode.length) {
    add(dim(`.env keys not referenced anywhere in code: ${unusedInCode.length}`));
    unusedInCode.slice(0, 24).forEach(k => add(dim(`  - ${k}`)));
    if (unusedInCode.length > 24) add(dim(`  … and ${unusedInCode.length-24} more`));
  } else {
    add(ok('no obviously unused .env keys (good)'));
  }

  // Marker summaries
  for (const [name, arr] of hits.entries()) {
    if (arr.length) {
      add(warn(`${name}: ${arr.length} hits`));
      arr.slice(0, 6).forEach(({file,line,text}) => add(dim(`  - ${path.relative(ROOT,file)}:${line}  ${text}`)));
      if (arr.length > 6) add(dim(`  … and ${arr.length-6} more`));
    } else {
      add(ok(`${name}: 0`));
    }
  }

  // TTLs & giant backoffs
  if (ttls.length) {
    add(warn(`long TTL/backoff constants found: ${ttls.length}`));
    const severe = ttls.filter(x => /315576000000|604800000|86400000/.test(x.context));
    const sample = (severe.length ? severe : ttls).slice(0, 6);
    sample.forEach(({file,line,context}) => add(dim(`  - ${path.relative(ROOT,file)}:${line}  ${context}`)));
    if ((severe.length ? severe : ttls).length > 6) add(dim(`  … and ${(severe.length ? severe : ttls).length-6} more`));
  } else {
    add(ok('no suspicious TTL/backoff literals detected'));
  }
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
    if (!jitoKey) add(warn('JITO_ENABLED=true but JITO_API_KEY missing'));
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
    const { jupQuotaStatus } = await import(pathToUrl(FILES.rateLimiters));
    const s = jupQuotaStatus?.() || {};
    add(ok(`tokens=${s.tokens}/${s.burst} qpm=${s.qpm} conc=${s.inFlight}/${s.maxConcurrency} coolingMs≈${s.coolingMs} gates=${s.mintGates}`));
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
  } catch (e) { add(warn(`Dexscreener check failed: ${e.message || e}`)); }
}

/* ------------------------------ Jito health ------------------------------- */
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

async function auditTelegram() {
  add(box('telegram'));
  if (!TG_TEST) { add(dim('skip (set DOCTOR_TG=1)')); return; }
  try {
    const mod = await import(pathToUrl(FILES.telegram));
    await mod?.sendTelegramMessage?.(`🧪 doctor.mjs test on ${os.hostname()}`);
    add(ok('test message sent'));
  } catch (e) {
    add(warn(`telegram test failed: ${e.message}`));
  }
}

function listProjectFiles() {
  const roots = [path.join(ROOT,'bot')];
  const files = [];
  for (const r of roots) {
    if (!exists(r)) continue;
    const stack = [r];
    while (stack.length) {
      const d = stack.pop();
      for (const n of fs.readdirSync(d)) {
        const p = path.join(d, n);
        const st = fs.statSync(p);
        if (st.isDirectory()) stack.push(p);
        else if (n.endsWith('.mjs')) files.push(p);
      }
    }
  }
  return files;
}
function buildImportGraph(files) {
  const graph = new Map();
  const rex = /from\s+['"](.+?)['"]|import\s+['"](.+?)['"]/g;
  for (const f of files) {
    const src = read(f);
    let m; const edges = new Set();
    while ((m = rex.exec(src))) {
      const spec = m[1] || m[2];
      if (!spec || !spec.startsWith('.')) continue;
      let dest = path.resolve(path.dirname(f), spec);
      if (!dest.endsWith('.mjs')) dest += '.mjs';
      if (exists(dest)) edges.add(dest);
    }
    graph.set(f, edges);
  }
  return graph;
}
function findCycles(graph) {
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map();
  const stack = [];
  const cycles = [];

  const dfs = (u) => {
    color.set(u, GRAY);
    stack.push(u);
    for (const v of (graph.get(u) || [])) {
      const c = color.get(v) ?? WHITE;
      if (c === WHITE) {
        dfs(v);
      } else if (c === GRAY) {
        const idx = stack.indexOf(v);
        if (idx >= 0) cycles.push(stack.slice(idx).concat(v));
      }
    }
    stack.pop();
    color.set(u, BLACK);
  };

  for (const u of graph.keys()) if ((color.get(u) ?? WHITE) === WHITE) dfs(u);
  return cycles;
}

function auditImports() {
  add(box('imports & cycles'));
  const files = listProjectFiles();
  const graph = buildImportGraph(files);
  const cycles = findCycles(graph);
  if (!cycles.length) add(ok('no circular imports detected'));
  else {
    add(warn(`circular imports: ${cycles.length}`));
    for (const cyc of cycles.slice(0, 6)) add('  - ' + cyc.map(p => path.relative(ROOT, p)).join(' -> '));
  }
}

function auditPolicy() {
  add(box('policy alignment'));
  const heur = [];
  const onlyDexSell = envS('SELL_ONLY_DEXES').toLowerCase();
  const onlyDexBuy  = envS('BUY_VENUE_PREFERENCE').toLowerCase();
  const lpMin = Number(process.env.POOL_MIN_LP_SOL ?? process.env.LP_MIN_SOL ?? 0.015);
  const earlyAbort = envB('EARLY_ABORT_NO_LP', 'true');
  const earlyAfter = envN('EARLY_ABORT_AFTER', 3);
  const strictHP   = envB('STRICT_SELLABILITY', 'false');
  const hardGate   = envB('JUP_TRADABLE_HARD_GATE', 'false') && !envB('IGNORE_NOT_TRADABLE', 'false');

  if (onlyDexSell && onlyDexSell.split(',').length === 1) heur.push('Single SELL_ONLY_DEXES may block sells on other venues.');
  if (onlyDexBuy  && onlyDexBuy.split(',').length  === 1) heur.push('Single BUY_VENUE_PREFERENCE may block discovery.');
  if (lpMin > 0.1) heur.push('LP_MIN_SOL > 0.1 SOL — discovery will be slow.');
  if (earlyAbort && earlyAfter <= 2) heur.push('EARLY_ABORT_AFTER <= 2 — likely to bail before route forms.');
  if (strictHP) heur.push('STRICT_SELLABILITY — denies buys when sell route is not perfect.');
  if (hardGate) heur.push('JUP_TRADABLE_HARD_GATE with NOT_TRADABLE will hard-stop buys.');
  if (!heur.length) add(ok('policy looks reasonable'));
  else { heur.forEach(h => add(warn(h))); }
}

function auditBackoffs() {
  add(box('notTradable backoffs'));
  const ntPath = path.join(P.data, 'notTradable.json');
  const map = readJsonSafe(ntPath, {});
  const now = Date.now();
  const active = Object.entries(map).filter(([_, t]) => Number(t) > now);
  if (!active.length) add(ok('no active backoffs'));
  else {
    const next = Math.min(...active.map(([, t]) => Number(t)));
    add(warn(`active=${active.length}; earliest clears ~${Math.max(0, Math.round((next - now) / 1000))}s`));
  }
}

function auditListeners() {
  add(box('listeners'));
  const HEARTBEAT = process.env.HEARTBEAT_FILE || path.join(P.data, 'heartbeat.txt');
  if (!exists(HEARTBEAT)) add(warn('heartbeat.txt not found (is mintListener running?)'));
  else {
    try {
      const raw = read(HEARTBEAT).trim();
      let stampMs = Number(raw);
      if (!Number.isFinite(stampMs)) {
        try {
          const hb = JSON.parse(raw);
          if (typeof hb?.t === 'number') {
            stampMs = hb.t;
          } else if (hb?.ts) {
            const d = Date.parse(hb.ts);
            if (Number.isFinite(d)) stampMs = d;
          }
        } catch {}
      }
      if (!Number.isFinite(stampMs) || stampMs <= 0) {
        add(warn('heartbeat unreadable.'));
      } else {
        const ageMs = Date.now() - stampMs;
        const ageS = Math.round(ageMs / 1000);
        add(ok(`mintListener heartbeat age: ${ageS}s`));
        if (ageS > 120) add(warn('mintListener heartbeat stale (>120s).'));
      }
    } catch (e) {
      add(warn('cannot read heartbeat: ' + e.message));
    }
  }

  const LIQ_SIG = path.join(P.data, 'wsLiqSignals.json');
  if (exists(LIQ_SIG)) {
    try {
      const sig = readJsonSafe(LIQ_SIG, { recent: [] });
      const recent = Array.isArray(sig?.recent) ? sig.recent.length : 0;
      add(ok(`wsLiqProbe recent signals: ${recent} (file present)`));
    } catch {
      add(warn('wsLiqSignals.json present but unreadable.'));
    }
  } else {
    add(dim('wsLiqSignals.json absent (OK if probe not writing file)'));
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
    const defaults = ['675kPX9MHTjS2zt1qfr1NVHuzeLXFQM9H24wFSUt1Mp8', 'RVKd61ztZW9Biv6j4zZz4dKKdTqvJdtpXwo1j3gt9M8'];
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

  // Use a sensible test notional; override with DOCTOR_PING_SOL (e.g. 0.001)
  const DRYRUN_AMOUNT_LAMPORTS = Math.max(
    1, Math.round(Number(process.env.DOCTOR_PING_SOL ?? 0.001) * 1e9)
  );

  // Optional deps
  let jFetch; let withJupQuotaForMint; let jup429Hook;
  try { ({ jFetch } = await import(pathToUrl(path.join(P.utils, 'http.mjs')))); } catch {}
  try { ({ withJupQuotaForMint, jup429Hook } = await import(pathToUrl(FILES.rateLimiters))); } catch {}

  let getKeypair, VersionedTransaction;
  try { ({ getKeypair } = await import(pathToUrl(FILES.wallet))); } catch {}
  try { ({ VersionedTransaction } = await import('@solana/web3.js')); } catch {}

  const jupMod = await jupBaseModPromise.catch(() => null);
  const JUP_HEADERS = headersForBase(jupMod);
  const { quote, swap } = jupPathSet(jupMod);
  const base = jupMod?.JUP_BASE_URL?.replace(/\/+$/,'') || 'https://quote-api.jup.ag';
  const WSOL = 'So11111111111111111111111111111111111111112';

  const KNOWN = new Map([
    ['USDC', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'],
    ['BONK', 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'],
  ]);
  const mintList = (envS('DRYRUN_MINTS', 'USDC,BONK')).split(',').map(s => s.trim()).map(s => KNOWN.get(s.toUpperCase()) || s);
  const venues   = (envS('DRYRUN_VENUES', 'pump,meteora,raydium,any')).split(',').map(s => s.trim().toLowerCase());

  const user = getKeypair?.().publicKey?.toBase58?.() || '11111111111111111111111111111111';

  function mapDex(v) {
    const x = String(v || '').toLowerCase();
    if (x.includes('pump')) return 'Pump';
    if (x.includes('meteora')) return 'Meteora,Meteora DLMM';
    if (x.includes('raydium')) return 'Raydium';
    if (x.includes('orca'))    return 'Orca';
    return '';
  }

  // jFetch (if present) with standardized options
  const qGet = async (url) => jFetch
    ? jFetch(url, { timeoutMs: 8000, retries: 0, headers: JUP_HEADERS, domain: 'JUPITER', tag: 'JUPITER', on429: jup429Hook })
    : fetchTO(url, { headers: JUP_HEADERS }, 8000);

  const qPost = async (url, body) => jFetch
    ? jFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...JUP_HEADERS },
        body: JSON.stringify(body),
        timeoutMs: 10000,
        retries: 0,
        domain: 'JUPITER',
        tag: 'JUPITER',
        on429: jup429Hook
      })
    : fetchTO(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...JUP_HEADERS },
        body: JSON.stringify(body)
      }, 10000);

  const tStart = Date.now();
  let tried = 0;

  for (const mint of mintList) {
    for (const venue of venues) {
      if (Date.now() - tStart > DRYRUN_BUDGET_MS) { add(dim('dry-run: time budget reached')); return; }
      if (tried >= DRYRUN_MAX_COMBOS) { add(dim(`dry-run: combo cap reached (${DRYRUN_MAX_COMBOS})`)); return; }
      tried++;

      try {
        const dex = mapDex(venue);

        const qp = new URLSearchParams({
          inputMint: WSOL,
          outputMint: mint,
          amount: String(DRYRUN_AMOUNT_LAMPORTS),
          slippageBps: String(envN('SLIPPAGE_BPS', 2000)),
          asLegacyTransaction: 'false',
          maxAccounts: String(JUP_MAX_ACCOUNTS),
          swapMode: 'ExactIn',
        });
        if (JUP_ONLY_DIRECT) { qp.append('onlyDirectRoutes','true'); qp.append('restrictIntermediateTokens','true'); }
        if (JUP_RESTRICT_TOKENS) qp.append('restrictIntermediateTokens','true');
        if (dex) qp.append('onlyDexes', dex);

        const quoteUrl = `${base}${quote}?${qp.toString()}`;

        const get = async () => qGet(quoteUrl);
        const res = withJupQuotaForMint ? await withJupQuotaForMint(mint, get) : await get();
        if (!res.ok) { add(warn(`dry-run ${venue} ${mint} quote: ${res.status}`)); continue; }
        const jq = await res.json();
        const route = Array.isArray(jq?.data) ? jq.data[0] : (jq?.inputMint ? jq : null);
        if (!route) { add(warn(`dry-run ${venue} ${mint} quote: no route`)); continue; }

        const elapsed = Date.now() - tStart;
        if (elapsed > Math.max(0, DRYRUN_BUDGET_MS - 1500)) {
          add(dim('dry-run: nearing budget — skipping swap-build to finish on time'));
          return;
        }

        const swapUrl = `${base}${swap}`;
        const body = {
          quoteResponse: route,
          userPublicKey: user,
          wrapAndUnwrapSol: true,
          dynamicComputeUnitLimit: true,
          slippageBps: envN('SLIPPAGE_BPS', 2000),
          asLegacyTransaction: false,
          useSharedAccounts: String(process.env.JUP_SHARED_ACCOUNTS ?? 'false') === 'true',
          prioritizationFeeLamports: 'auto',
          ...(dex ? { restrictDexes: [dex] } : {}),
        };

        const post = async () => qPost(swapUrl, body);
        const rs = withJupQuotaForMint ? await withJupQuotaForMint(mint, post) : await post();
        if (!rs.ok) { add(warn(`dry-run ${venue} ${mint} swap-build: ${rs.status}`)); continue; }
        const js = await rs.json();
        if (!js?.swapTransaction) { add(warn(`dry-run ${venue} ${mint}: no tx`)); continue; }

        try {
          if (VersionedTransaction) {
            const tx = VersionedTransaction.deserialize(Buffer.from(js.swapTransaction, 'base64'));
            const instr = tx.message.compiledInstructions?.length ?? tx.message.instructions?.length ?? 0;
            add(ok(`dry-run ${venue} ${mint}: route ok, tx instructions=${instr}`));
          } else {
            add(ok(`dry-run ${venue} ${mint}: route ok, tx built`));
          }
        } catch {
          add(ok(`dry-run ${venue} ${mint}: route ok (decode skipped)`));
        }
      } catch (e) {
        add(warn(`dry-run ${venue} ${mint} failed: ${e.message}`));
      }
    }
  }
}

/* --------------------------- QPM calibration ---------------------- */
async function auditCalQpm() {
  add(box('qpm calibration'));
  if (!CAL_QPM) { add(dim('skip (set DOCTOR_CAL_QPM=1)')); return; }
  try {
    const jupMod = await jupBaseModPromise.catch(() => null);
    const JUP_HEADERS = headersForBase(jupMod);
    const { quote } = jupPathSet(jupMod);
    const WSOL = 'So11111111111111111111111111111111111111112';
    const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const base = jupMod?.JUP_BASE_URL?.replace(/\/+$/,'') || 'https://quote-api.jup.ag';

    const qp = new URLSearchParams({
      inputMint: WSOL,
      outputMint: USDC,
      amount: '10000',
      maxAccounts: String(JUP_MAX_ACCOUNTS),
      slippageBps: '50',
      asLegacyTransaction: 'false',
      swapMode: 'ExactIn',
    });
    const url = `${base}${quote}?${qp.toString()}`;

    let okCount = 0, r429 = 0;
    for (let i = 0; i < 4; i++) {
      const r = await fetchTO(url, { headers: JUP_HEADERS }, 8000);
      if (r.status === 429) r429++;
      if (r.ok) okCount++;
      await new Promise(r => setTimeout(r, 300));
    }
    add(ok(`ramp results: ok=${okCount}  429=${r429}  (#=4)`));
    if (r429 > 0) add(warn('Near/over Jup QPM; reduce concurrency and/or set JUP_API_KEY (Pro/Ultra).'));
  } catch (e) {
    add(warn(`qpm calibration failed: ${e.message}`));
  }
}

/* ------------------------------- reporting -------------------------------- */
function countKinds(lines) {
  return {
    pass: lines.filter(l => l.startsWith('✅')).length,
    warn: lines.filter(l => l.startsWith('⚠️')).length,
    fail: lines.filter(l => l.startsWith('❌')).length,
  };
}
function writeReport(lines) {
  if (!WRITE) return;
  try {
    const dir = path.join(P.data, 'doctor');
    fs.mkdirSync(dir, { recursive: true });
    const meta = {
      generatedAt: new Date().toISOString(),
      node: process.version,
      host: os.hostname(),
      args: {
        DOCTOR_NET: NET_OK, DOCTOR_RPC: RPC_OK, DOCTOR_TG: TG_TEST, DOCTOR_DRYRUN: DRYRUN,
        DOCTOR_WRITE: WRITE, DOCTOR_STRICT: STRICT, DOCTOR_WATCH_SEC: WATCH_S,
        DOCTOR_HTTP: HTTP_OK, DOCTOR_RAYDIUM: RAYDIUM_OK, DOCTOR_CAL_QPM: CAL_QPM, DOCTOR_LOOP_LAG: LOOP_LAG, DOCTOR_SCAN: FILE_SCAN_OK,
        DRYRUN_VENUES: envS('DRYRUN_VENUES', ''), DRYRUN_MINTS: envS('DRYRUN_MINTS', '')
      },
      counts: countKinds(lines),
    };
    const base = `doctor-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    const json = {
      ...meta,
      output: lines,
      envSnapshot: {
        RPC_URL: envS('RPC_URL') ? '***' : '',
        RPC_URLS: envS('RPC_URLS') ? '***' : '',
        JUP_API_KEY: envS('JUP_API_KEY') ? '***' : '',
        COMMITMENT: envS('COMMITMENT', 'confirmed'),
        LP_MIN_SOL: envS('LP_MIN_SOL') || envS('POOL_MIN_LP_SOL') || '',
        SLIPPAGE_BPS: envS('SLIPPAGE_BPS') || '',
        SELL_SLIPPAGE_BPS: envS('SELL_SLIPPAGE_BPS') || '',
        BUY_VENUE_PREFERENCE: envS('BUY_VENUE_PREFERENCE') || '',
        SELL_ONLY_DEXES: envS('SELL_ONLY_DEXES') || '',
        PORT: envS('PORT') || '',
        BLOCK_HELIUS: envS('BLOCK_HELIUS', ''),
      }
    };
    fs.writeFileSync(path.join(dir, `${base}.json`), JSON.stringify(json, null, 2));

    const md = [
      `# Doctor Report`,
      ``,
      `- Host: ${meta.host}`,
      `- Time: ${meta.generatedAt}`,
      `- Node: ${meta.node}`,
      `- PASS: ${meta.counts.pass}  WARN: ${meta.counts.warn}  FAIL: ${meta.counts.fail}`,
      ``,
      '```text',
      ...lines,
      '```',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, `${base}.md`), md);
    console.log(dim(`\nwritten: ${path.join(dir, `${base}.md`)}`));
  } catch (e) {
    console.log(warn('failed to write report: ' + e.message));
  }
}

/* ---------------------------------- main ---------------------------------- */
async function runOnce() {
  OUT.length = 0;

  console.log(dim(`[doctor] root: ${ROOT}`));
  console.log(dim(`[doctor] node: ${process.version}`));

  const major = Number(process.versions.node.split('.')[0] || 0);
  if (major < 18) { add(err('Node v18+ required')); finish(); return; }
  add(ok('Node v18+ (OK)'));

  await withStage('auditEnv', auditEnv);
  await withStage('auditWallet', auditWallet);
  await withStage('auditData', auditData);
  await withStage('auditPatches', auditPatches, 8000);
  await withStage('auditLimiter', auditLimiter, 6000);
  await withStage('auditRpc', auditRpc, 10000);
  await withStage('auditNet', auditNet, 12000);
  await withStage('auditSender', auditSender, 8000);
  await withStage('auditJito', auditJito, 8000);
  await withStage('auditMintVenues', auditMintVenues, 12000);
  await withStage('auditTelegram', auditTelegram, 6000);

  // static source scan (no imports; always works)
  await withStage('auditFileScan', auditFileScan, 15000);

  await withStage('auditImports', auditImports, 12000);
  await withStage('auditPolicy', auditPolicy, 4000);
  await withStage('auditBackoffs', auditBackoffs, 3000);
  await withStage('auditListeners', auditListeners, 4000);
  await withStage('auditHttp', auditHttp, 8000);
  await withStage('auditLoopLag', auditLoopLag, 4000);
  await withStage('auditRaydium', auditRaydium, 15000);

  await withStage('dryRun', dryRun, Math.max(DRYRUN_BUDGET_MS + 5000, 10000));
  await withStage('auditCalQpm', auditCalQpm, 8000);

  finish();
}

function finish() {
  console.log(OUT.join('\n'));
  console.log(`\n${bold('== summary ==')}`);
  const counts = countKinds(OUT);
  if (!counts.fail) console.log(ok('no blocking errors found'));
  const warns = OUT.filter(l => l.startsWith('⚠️'));
  if (warns.length) {
    console.log(warn('attention points:') + ` ${warns.length}`);
    for (const w of warns.slice(0, 8)) console.log('  ' + w.replace(/^⚠️\s+/, ''));
    if (warns.length > 8) console.log(dim(`  … and ${warns.length - 8} more`));
  }
  writeReport(OUT);
  if (STRICT && counts.fail) process.exit(1);
}

// Wait for optional patch imports to settle, then run
(async () => {
  await initPatches.catch(() => {});
  if (WATCH_S > 0) {
    console.log(dim(`watch mode every ${WATCH_S}s — Ctrl+C to stop`));
    for (;;) { await runOnce(); await new Promise(r => setTimeout(r, WATCH_S * 1000)); }
  } else {
    await runOnce();
  }
})().catch(e => {
  console.error(err(e.stack || e.message));
  if (STRICT) process.exit(1);
});
