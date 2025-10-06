// File: bot/utils/mintListener.mjs
// RPC-only mint listener (no Helius helpers). WS subscription + robust heartbeat.
// Patch highlights:
// - Broader init detection (InitializeMint2 / InitializeImmutableOwner) with switchable strict/loose modes
// - Per-minute parsed-TX budget + live counters (protects rate limits/credits)
// - Optional allowlist/denylist filters for mints
// - Cooldown per mint + signature TTL de-dupe
// - Safe WS lifecycle logging + pooled RPC from rpcRouter
// - NEW: built-in base-mint denylist (WSOL/USDC/USDT) so they never trigger work

import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import path from 'path';
import { PublicKey } from '@solana/web3.js';
import {
  getPrimaryConnection,
  getScanConnection,
  currentRpcUrl,
  currentWsUrl,
} from './rpcRouter.mjs';
import { handleMint } from '../trading/handleMint.mjs';
import { startWsLiqProbe } from '../listeners/wsLiqProbe.mjs';
import './telegramBot.mjs';
import { touchHeartbeat, startHeartbeat } from './heartbeat.mjs';

// (optional) poolListener side-effect: load if present, otherwise stub globals
try {
  await import('../listeners/poolListener.mjs');
} catch {
  globalThis.addPoolWatch ??= () => {};
  globalThis.enqueuePoolWatch ??= () => {};
  globalThis._wsRouteDex ??= new Map();
}

/* ------------------------------- Env ------------------------------------ */
const MINT_LISTENER_ENABLED       = String(process.env.MINT_LISTENER_ENABLED ?? 'true') === 'true';
// Filter strictness: 'strict' (default) = only initialize ops; 'loose' adds MintTo
// Also supports: 'init-only' and 'mintto-only'
const MINT_LOGS_FILTER            = (process.env.MINT_LOGS_FILTER || 'strict').toLowerCase();
// Cap on how many parsed-tx calls we allow per minute
const MINT_PARSE_TX_MAX_PER_MIN   = Number(process.env.MINT_PARSE_TX_MAX_PER_MIN ?? 600); // ~10/sec default

const DEBUG_MINTS                 = String(process.env.DEBUG_MINTS ?? 'false') === 'true';
const HEARTBEAT_FILE              = process.env.HEARTBEAT_FILE || './data/heartbeat.txt';
const DEBUG_LOG                   = process.env.DEBUG_LOG || './data/mintDebug.log';
const POOL_WATCH_ON_MINT          = String(process.env.POOL_WATCH_ON_MINT ?? 'true') === 'true';
const WS_LIQ_PROBE_ENABLED        = String(process.env.WS_LIQ_PROBE_ENABLED ?? 'true') === 'true';
const BOT_INACTIVITY_MIN          = Number(process.env.BOT_INACTIVITY_MIN || 30);
const MINT_TG_NOTIFY              = String(process.env.MINT_TG_NOTIFY ?? 'false') === 'true';
const MINT_TG_SIG_LINK            = String(process.env.MINT_TG_SIG_LINK ?? 'true') === 'true';
const MINT_LISTENER_AUTOSTART     = String(process.env.MINT_LISTENER_AUTOSTART ?? 'true') === 'true';

// Optional allow/deny filters (CSV of base58 mint addresses)
const MINT_ALLOWLIST = new Set(
  String(process.env.MINT_ALLOWLIST || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
);
const MINT_DENYLIST = new Set(
  String(process.env.MINT_DENYLIST || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
);

// **Built-in base-mint denylist** (avoid bogus “new mint” like WSOL/USDC/USDT)
const BASE_DENYLIST = (() => {
  const builtIn = [
    // WSOL
    'So11111111111111111111111111111111111111112',
    // USDC (SPL-2019)
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    // USDT (SPL-2019)
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  ];
  const extra = String(process.env.MINT_BASE_DENYLIST_CSV || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return new Set([...builtIn, ...extra]);
})();

const MINT_LOGS_COMMITMENT = (() => {
  const c = String(process.env.MINT_LOGS_COMMITMENT || 'processed').toLowerCase();
  return ['processed', 'confirmed', 'finalized'].includes(c) ? c : 'processed';
})();
// Use the same commitment for parsing that we use for subscription
const PARSE_COMMITMENT = MINT_LOGS_COMMITMENT || 'processed';

/* --------------------- pooled connections & boot logs -------------------- */
const rpcConn = getPrimaryConnection(MINT_LOGS_COMMITMENT);
const wsConn  = getScanConnection(MINT_LOGS_COMMITMENT);

console.log('[mintListener] booting…');
console.log(`[mintListener] using pooled RPC from rpcRouter -> ${currentRpcUrl()}`);

function classifyWs(ep) {
  if (!ep) return '(unknown)';
  if (/helius|rpc\.helius/i.test(ep)) return 'Helius WS';
  if (/mainnet-beta\.solana\.com/i.test(ep)) return 'Public WS';
  return 'WS';
}
(() => {
  const guess = (process.env.RPC_WS_URLS || process.env.RPC_WS_URL || '')
    .split(',')[0]?.trim() || '';
  if (guess) console.log(`[mintListener] ${classifyWs(guess)} (env): ${guess}`);
  setTimeout(() => {
    const ep = currentWsUrl();
    if (ep) console.log(`[mintListener] ${classifyWs(ep)} (live): ${ep}`);
    else    console.log('[mintListener] WS endpoint not exposed by web3 (OK)');
  }, 500);
})();

/* ------------------------------- utils ----------------------------------- */
function escapeHtml(s = '') { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function bold(s) { return `<b>${escapeHtml(s)}</b>`; }
function code(s) { return `<code>${escapeHtml(s)}</code>`; }
function link(url, label = 'solscan') { const safe = String(url).replace(/"/g, '%22'); return `<a href="${safe}">${escapeHtml(label)}</a>`; }
function appendDebug(entry) { if (!DEBUG_MINTS) return; try { fs.mkdirSync(path.dirname(DEBUG_LOG), {recursive:true}); fs.appendFileSync(DEBUG_LOG, `[${new Date().toISOString()}] ${entry}\n`); } catch {} }
function tg(html) { if (!MINT_TG_NOTIFY) return; try { globalThis.sendTelegramMessage?.(html, { parse_mode: 'HTML' }); } catch {} }

/* ----------------------------- program ids ------------------------------- */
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

/* -------------------------------- state ---------------------------------- */
const SIGNATURE_TTL_MS = Number.isFinite(Number(process.env.MINT_SIGNATURE_TTL_MS))
  ? Number(process.env.MINT_SIGNATURE_TTL_MS) : 5 * 60_000;

const seenSignatures = new Map(); // sig -> ts
const recentMints = new Map();    // mint -> lastTs
const MINT_COOLDOWN_MS = Number.isFinite(Number(process.env.MINT_LISTENER_COOLDOWN_MS))
  ? Number(process.env.MINT_LISTENER_COOLDOWN_MS) : 60_000;

let totalLogs = 0;
let totalSkipped = 0;
let totalMints = 0;
let lastMintTs = Date.now();

// minute-window counters + parse budget
let winFrames = 0, winMatched = 0, winParsed = 0;
let parseBudget = MINT_PARSE_TX_MAX_PER_MIN;
setInterval(() => {
  console.log(`[mintListener] ⏱️ last60s frames=${winFrames} matched=${winMatched} parsedTx=${winParsed} budget=${parseBudget}`);
  winFrames = winMatched = winParsed = 0;
  parseBudget = MINT_PARSE_TX_MAX_PER_MIN;
}, 60_000);

function cooledDown(mint) { return (Date.now() - (recentMints.get(mint)||0)) > MINT_COOLDOWN_MS; }
function touchMint(mint) { recentMints.set(mint, Date.now()); }
function sweepSeen(){ const now = Date.now(); for (const [sig,ts] of seenSignatures) if (now - ts > SIGNATURE_TTL_MS) seenSignatures.delete(sig); }

/* ---------------------------- mint detection ----------------------------- */
// Strict prefilter: only true initialization ops by default.
// 'loose' mode also matches MintTo (can be very noisy/expensive).
function looksLikeMint(lines = []) {
  const j = Array.isArray(lines) ? lines.join(' ') : String(lines || '');
  const hasInit =
    j.includes('InitializeMint') || j.includes('Instruction: InitializeMint') ||
    j.includes('InitializeMint2') || j.includes('Instruction: InitializeMint2') ||
    j.includes('InitializeImmutableOwner') || j.includes('Instruction: InitializeImmutableOwner');
  const hasMintTo = j.includes('MintTo') || j.includes('Instruction: MintTo');

  if (MINT_LOGS_FILTER === 'init-only' || MINT_LOGS_FILTER === 'strict') return hasInit;
  if (MINT_LOGS_FILTER === 'mintto-only') return hasMintTo;
  // 'loose'
  return hasInit || hasMintTo;
}

async function getParsedTx(signature) {
  try {
    return await rpcConn.getParsedTransaction(signature, {
      commitment: PARSE_COMMITMENT,
      maxSupportedTransactionVersion: 0
    });
  } catch (e) {
    appendDebug(`[getParsedTransaction] ${signature} error: ${e?.message || e}`);
    return null;
  }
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
  if (BASE_DENYLIST.has(mint)) return false;              // built-in base mints (WSOL/USDC/USDT)
  if (MINT_DENYLIST.size && MINT_DENYLIST.has(mint)) return false;
  if (MINT_ALLOWLIST.size && !MINT_ALLOWLIST.has(mint)) return false;
  return true;
}

/* -------------------------------- handler -------------------------------- */
async function onLogFrame(frame, label) {
  try {
    touchHeartbeat(HEARTBEAT_FILE);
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

    // Guard: cap parsed-tx lookups per minute
    if (parseBudget <= 0) {
      appendDebug(`[skip-ptx] minute budget exhausted; sig=${signature}`);
      totalSkipped++;
      return;
    }
    parseBudget--;

    const pTx = await getParsedTx(signature);
    if (!pTx) { totalSkipped++; return; }
    winParsed++;

    // sanity: ensure token program touched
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

      console.log(`[mintListener] 🆕 New mint: ${mint} (sig ${signature})`);
      appendDebug(`✅ Mint ${mint} from ${label} (sig ${signature})`);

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

      try { await handleMint(mint); } catch (e) { appendDebug(`handleMint(${mint}) error: ${e?.message || e}`); }
    }

    if (totalLogs % 25 === 0) {
      console.log(`[mintListener] 📊 Logs: ${totalLogs} | Mints: ${totalMints} | Skipped: ${totalSkipped}`);
    }
  } catch (e) {
    appendDebug(`[onLogFrame] error: ${e?.message || e}`);
  }
}

/* --------------------------------- start --------------------------------- */
export function startMintListener() {
  if (!MINT_LISTENER_ENABLED) {
    console.log('[mintListener] ⛔ Disabled by MINT_LISTENER_ENABLED=false');
    return;
  }
  if (globalThis._mintListenerStarted) return;
  globalThis._mintListenerStarted = true;

  // continuous heartbeat (independent of incoming mints)
  const stopHb = startHeartbeat({ file: HEARTBEAT_FILE, label: 'mint' });
  process.on('exit', () => { try { stopHb?.(); } catch {} });

  // first touch so dashboards flip to "active" right away
  touchHeartbeat(HEARTBEAT_FILE);

  if (WS_LIQ_PROBE_ENABLED) {
    try { startWsLiqProbe(); } catch (e) { console.error('[mintListener] ⚠️ startWsLiqProbe failed:', e?.message || e); }
  }

  const startupEp = (process.env.RPC_WS_URLS || process.env.RPC_WS_URL || '').split(',')[0]?.trim() || '';
  console.log(`[mintListener] ✅ RPC onLogs subscriptions starting -> ${classifyWs(startupEp)}  commitment=${MINT_LOGS_COMMITMENT}`);

  // Surface WS lifecycle signals (best-effort)
  try {
    wsConn._rpcWebSocket?.on?.('open',  () => console.log('[mintListener] WS open'));
    wsConn._rpcWebSocket?.on?.('close', (c) => console.warn('[mintListener] WS close', c));
    wsConn._rpcWebSocket?.on?.('error', (e) => console.warn('[mintListener] WS error', e?.message || e));
  } catch {}

  const activeSubs = [];

  if (TOKEN_2019) {
    const id2019 = wsConn.onLogs(TOKEN_2019, (f) => onLogFrame(f, 'token-2019'), MINT_LOGS_COMMITMENT);
    activeSubs.push({ label: 'token-2019', id: id2019, pid: TOKEN_2019.toBase58() });
  }
  if (TOKEN_2022) {
    const id2022 = wsConn.onLogs(TOKEN_2022, (f) => onLogFrame(f, 'token-2022'), MINT_LOGS_COMMITMENT);
    activeSubs.push({ label: 'token-2022', id: id2022, pid: TOKEN_2022.toBase58() });
  } else {
    console.log('[mintListener] ℹ️ TOKEN_2022 disabled — Token-2022 subscription is off.');
  }

  if (!activeSubs.length) {
    console.error('[mintListener] ❌ No valid SPL-Token program ids to subscribe to. Check TOKEN_2019 / TOKEN_2022.');
    return;
  }

  console.log(`[mintListener] 📡 Subscribed: ${activeSubs.map(s => `${s.label}(${s.pid})#${s.id}`).join(', ')}`);

  // Unsubscribe gracefully on shutdown (nice-to-have)
  const cleanup = () => {
    try {
      for (const s of activeSubs) wsConn.removeOnLogsListener?.(s.id);
    } catch {}
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT',  cleanup);

  setInterval(() => {
    touchHeartbeat(HEARTBEAT_FILE);
    const minutes = (Date.now() - lastMintTs) / 60000;
    if (minutes >= BOT_INACTIVITY_MIN) {
      try { tg(`⚠️ No mints detected in the last ${BOT_INACTIVITY_MIN} minutes.`); } catch {}
      lastMintTs = Date.now(); // notify once per window
    }
  }, 60_000);
}

// Auto-start
if (import.meta.url === `file://${process.argv[1]}`) {
  startMintListener();
} else if (MINT_LISTENER_AUTOSTART && MINT_LISTENER_ENABLED) {
  setTimeout(startMintListener, 0);
}
