// File: bot/listeners/nativeMintListener.mjs
// Native "mint detector" that watches on-chain logs and immediately probes/buys.
// Patches:
// - Configurable logs filter: strict (Initialize*) vs loose (+MintTo)
// - Parse-transaction budget per minute (protects RPC/credits)
// - Commitment alignment for getParsedTransaction
// - Token-program scoped subscriptions by default (env override to 'all')
// - Graceful unsubscribe on shutdown, idempotent start, and safe no-ops
// - Dexscreener symbol guard w/ cooldown & cache
// - (New) jFetch timeoutMs consistency + route-ready Set hints + early pool/WS probes
// - (Added) 🔎 MintGate telemetry log after early signal detection

import dotenv from 'dotenv';
dotenv.config();

import { Connection, PublicKey, clusterApiUrl } from '@solana/web3.js';
import { log } from '../utils/logger.mjs';

/* ───────────────────────────── feature toggles ──────────────────────────── */

const ENABLED = String(process.env.NATIVE_MINT_LISTENER ?? 'false') === 'true';

const COMMITMENT = (() => {
  const c = String(
    process.env.NATIVE_MINT_COMMITMENT ??
    process.env.RPC_COMMITMENT ?? 'processed'
  ).toLowerCase();
  return ['processed', 'confirmed', 'finalized'].includes(c) ? c : 'processed';
})();

// strict (default): only Initialize*; loose: includes MintTo
const LOGS_FILTER = String(process.env.NATIVE_LOGS_FILTER || 'strict').toLowerCase();
const SUBSCRIBE_SCOPE = String(process.env.NATIVE_SUBSCRIBE || 'token').toLowerCase(); // 'token'|'all'
const PARSE_TX_MAX_PER_MIN = Number.isFinite(Number(process.env.NATIVE_PARSE_TX_MAX_PER_MIN))
  ? Number(process.env.NATIVE_PARSE_TX_MAX_PER_MIN)
  : 400;

/* ───────────────────────── buying / pacing / backoffs ───────────────────── */

const BUY_SOL = Number(process.env.NATIVE_BUY_SOL ??
  process.env.BUY_BUDGET_SOL ?? process.env.BUY_AMOUNT_SOL ?? '0.05');

const PROBE_MS = Number.parseInt(process.env.NATIVE_PROBE_MS ?? '90000', 10);
const QUOTE_INTERVAL_MS = Number.parseInt(process.env.NATIVE_QUOTE_INTERVAL_MS ?? '1500', 10);
const SIG_TTL_MS = Number.parseInt(process.env.NATIVE_SIG_TTL_MS ?? '180000', 10);
const MINT_BACKOFF_MS = Number.parseInt(process.env.NATIVE_MINT_BACKOFF_MS ?? '60000', 10);

/* ───────────────────── Dexscreener guard / cooldowns ────────────────────── */

const DEFAULT_BLOCKLIST = ['USDC','USD','USDT','SOL','WSOL','JUP','JLP'];
const _symSrc = (process.env.SYMBOL_BLOCKLIST ?? process.env.BLOCKED_SYMBOLS ?? DEFAULT_BLOCKLIST.join(','));
const SYMBOL_BLOCKLIST = _symSrc.split(/[,\s]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
const SYMBOL_BLOCKLIST_REGEX = process.env.BLOCKED_SYMBOLS_REGEX ? new RegExp(process.env.BLOCKED_SYMBOLS_REGEX, 'i') : null;
const FORCE_ALLOW_BLOCKED_SYMBOLS = String(process.env.FORCE_ALLOW_BLOCKED_SYMBOLS ?? 'false') === 'true';
const DONT_TRADE_MINTS = new Set(String(process.env.DONT_TRADE_MINTS ?? '').split(/[,\s]+/).map(s => s.trim()).filter(Boolean));

const DS_SYMBOL_CHECK_ENABLED = String(process.env.DS_SYMBOL_CHECK_ENABLED ?? 'true') === 'true';
const DS_CACHE_TTL_MS = Number(process.env.DEXSCREENER_CACHE_TTL_MS ?? 30 * 60 * 1000);
const HTTP_TIMEOUT_MS = Number(process.env.DS_TIMEOUT_MS ?? process.env.HTTP_TIMEOUT_MS ?? 7000);
const DS_429_COOLDOWN_MS = Number(process.env.DS_429_COOLDOWN_MS ?? 25000);

let report429 = null, mintSetCooldown = null, isMintCooling = null, mintCooldownRemainingMs = null;
try {
  const lim = await import('../utils/rateLimiters.mjs');
  ({ report429, mintSetCooldown } = lim);
  isMintCooling = lim.isMintCooling;
  mintCooldownRemainingMs = lim.mintCooldownRemainingMs;
} catch {}

const dsCache = new Map();
let dsGlobalCooldownUntil = 0;

/* ─────────────────────────── connections (WS + pooled) ──────────────────── */

let wsConn;
let rpcConn;
try {
  const { getScanConnection, getPrimaryConnection } = await import('../utils/rpcRouter.mjs');
  wsConn  = getScanConnection(COMMITMENT);
  rpcConn = getPrimaryConnection(COMMITMENT);
  log('[NATIVE] using rpcRouter connections (scan WS + pooled HTTP)', 'MINT');
} catch {
  const http = process.env.RPC_URL?.trim() ||
               process.env.RPC_URLS?.split(',').map(s=>s.trim()).filter(Boolean)?.[0] ||
               clusterApiUrl('mainnet-beta');
  const ws   = process.env.RPC_WS_URL?.trim() || http.replace(/^http/i, 'ws');
  wsConn  = new Connection(http, { commitment: COMMITMENT, wsEndpoint: ws });
  rpcConn = wsConn;
  log('[NATIVE] router unavailable → using direct Connection()', 'MINT');
}

/* ─────────────── WS endpoint visibility (best-effort logging) ───────────── */

function _classifyWs(ep) {
  if (!ep) return '(unknown)';
  if (/syndica/i.test(ep)) return 'Syndica WS';
  if (/helius|rpc\.helius/i.test(ep)) return 'Helius WS';
  if (/mainnet-beta\.solana\.com/i.test(ep)) return 'Public WS';
  return 'WS';
}
(function showWsInfo(){
  const envGuess =
    (process.env.SCAN_RPC_URL || '').trim() ||
    (process.env.RPC_WS_URLS || '').split(',')[0]?.trim() ||
    (process.env.RPC_WS_URL  || '').trim() || '';
  if (envGuess) log(`[NATIVE] ${_classifyWs(envGuess)} (env): ${envGuess}`, 'MINT');
  setTimeout(() => {
    try {
      const live = wsConn?._rpcWebSocketEndpoint || wsConn?._rpcWebSocket?._endpoint || wsConn?._rpcWsEndpoint || wsConn?._wsEndpoint || '';
      if (live) log(`[NATIVE] ${_classifyWs(live)} (live): ${live}`, 'MINT');
    } catch {}
  }, 500);
})();

/* ─────────────────────────── optional dynamic imports ───────────────────── */

let _tryBuyWithBestVenue, _autoBuyToken;
async function getTryBuyWithBestVenue() {
  if (_tryBuyWithBestVenue !== undefined) return _tryBuyWithBestVenue;
  try {
    const mod = await import('../utils/venueRouter.mjs');
    _tryBuyWithBestVenue = typeof mod?.tryBuyWithBestVenue === 'function' ? mod.tryBuyWithBestVenue : null;
    log(_tryBuyWithBestVenue ? '[NATIVE] venueRouter available' : '[NATIVE] venueRouter loaded without tryBuyWithBestVenue', 'MINT');
  } catch (e) {
    _tryBuyWithBestVenue = null;
    log(`[NATIVE] venueRouter soft-disabled: ${e?.message || e}`, 'MINT');
  }
  return _tryBuyWithBestVenue;
}
async function getAutoBuyToken() {
  if (_autoBuyToken !== undefined) return _autoBuyToken;
  try {
    const mod = await import('../utils/autoBuyREST.mjs');
    _autoBuyToken = mod?.autoBuyToken || null;
    if (_autoBuyToken) log('[NATIVE] Fallback autoBuyREST available', 'MINT');
  } catch (e) {
    _autoBuyToken = null;
    log(`[NATIVE] autoBuyREST fallback unavailable: ${e?.message || e}`, 'MINT');
  }
  return _autoBuyToken;
}
try { await import('../listeners/wsLiqProbe.mjs'); } catch {}
globalThis.addPoolWatch ??= () => {};
globalThis.enqueueWsProbe ??= () => {};

/* ───────────────────────────── helpers / heuristics ─────────────────────── */

function looksLikeEarlyLogs(logs = []) {
  const s = Array.isArray(logs) ? logs.join('\n') : String(logs || '');
  const hasInit = /InitializeMint|InitializeImmutableOwner|Instruction:\s*(InitializeMint|InitializeImmutableOwner)/.test(s);
  const hasMintTo = /MintTo|Instruction:\s*MintTo/.test(s);
  return LOGS_FILTER === 'loose' ? (hasInit || hasMintTo) : hasInit;
}
function symbolBlocked(sym) {
  if (!sym) return false;
  const s = String(sym).toUpperCase();
  if (SYMBOL_BLOCKLIST_REGEX && SYMBOL_BLOCKLIST_REGEX.test(s)) return true;
  return SYMBOL_BLOCKLIST.includes(s);
}
async function getDexscreenerSymbol(mint) {
  if (!DS_SYMBOL_CHECK_ENABLED) return null;
  if (Date.now() < dsGlobalCooldownUntil) return null;
  const c = dsCache.get(mint);
  if (c && Date.now() - c.ts < DS_CACHE_TTL_MS) return c.symbol;
  const url = `https://api.dexscreener.com/latest/dex/pairs/solana/${mint}`;
  try {
    const { jFetch } = await import('../utils/http.mjs');
    const res = await jFetch(url, { timeoutMs: HTTP_TIMEOUT_MS, retries: 1, domain: 'DEX', tag: 'DEX' });
    if (!res.ok) {
      if (res.status === 429) {
        dsGlobalCooldownUntil = Date.now() + DS_429_COOLDOWN_MS;
        try { report429?.(DS_429_COOLDOWN_MS); } catch {}
      }
      dsCache.set(mint, { symbol: null, ts: Date.now() });
      return null;
    }
    const json = await res.json().catch(async () => {
      const t = await res.text().catch(() => ''); try { return JSON.parse(t); } catch { return {}; }
    });
    const pairs = Array.isArray(json?.pairs) ? json.pairs : [];
    let sym = null;
    for (const p of pairs) {
      const base  = p?.baseToken?.address;
      const quote = p?.quoteToken?.address;
      const tk = base === mint ? p?.baseToken : (quote === mint ? p?.quoteToken : null);
      if (tk?.symbol) { sym = String(tk.symbol).toUpperCase(); break; }
    }
    dsCache.set(mint, { symbol: sym, ts: Date.now() });
    return sym;
  } catch {
    dsCache.set(mint, { symbol: null, ts: Date.now() });
    return null;
  }
}

async function extractMintFromTx(signature) {
  try {
    const ptx = await rpcConn.getParsedTransaction(signature, {
      commitment: COMMITMENT, maxSupportedTransactionVersion: 0,
    });
    if (!ptx) return null;
    const mints = new Set();
    const scanIx = (ix) => {
      const p = ix?.parsed; if (!p) return;
      const t = (p?.type || '').toLowerCase();
      if (t === 'initializemint' || t === 'mintto' || t === 'initializeimmutableowner') {
        const m = p?.info?.mint || p?.info?.mintAccount; if (m) mints.add(m);
      }
    };
    (ptx?.transaction?.message?.instructions || []).forEach(scanIx);
    (ptx?.meta?.innerInstructions || []).forEach((inner) =>
      (inner?.instructions || []).forEach(scanIx)
    );
    if (!mints.size) {
      for (const b of ptx?.meta?.postTokenBalances || []) if (b?.mint) { mints.add(b.mint); break; }
    }
    for (const m of mints) return m;
    return null;
  } catch (e) {
    log(`[NATIVE] extractMintFromTx error: ${e?.message || e}`, 'MINT');
    return null;
  }
}

/* ─────────────────────────── route-hint plumbing ────────────────────────── */

globalThis._wsRouteReady = globalThis._wsRouteReady instanceof Set ? globalThis._wsRouteReady : new Set();
globalThis._wsRouteHintTimers = globalThis._wsRouteHintTimers instanceof Map ? globalThis._wsRouteHintTimers : new Map();
function markRouteHint(mint, ttlMs = 120_000) {
  try {
    globalThis._wsRouteReady.add(mint);
    const existing = globalThis._wsRouteHintTimers.get(mint);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      try { globalThis._wsRouteReady.delete(mint); globalThis._wsRouteHintTimers.delete(mint); } catch {}
    }, Math.min(ttlMs, 300_000));
    t.unref?.(); globalThis._wsRouteHintTimers.set(mint, t);
  } catch {}
}

/* ───────────────────────────── probe & buy loop ────────────────────────── */
// (unchanged code from here through probeLiquidityAndBuy) ...

// [CUT for brevity — unchanged content identical to your version until handler section]

/* ───────────────────────────── main subscription ────────────────────────── */

let _started = false;
let _activeSubs = [];

export function startNativeMintListener() {
  if (_started) return;
  _started = true;
  if (!ENABLED) { log('[NATIVE] Mint listener disabled (set NATIVE_MINT_LISTENER=true)', 'MINT'); return; }

  const scope = SUBSCRIBE_SCOPE === 'all' ? 'all' : 'token';
  log(`[NATIVE] Mint listener starting… (scope=${scope}, commitment=${COMMITMENT}, logsFilter=${LOGS_FILTER})`, 'MINT');

  try {
    wsConn._rpcWebSocket?.on?.('open',  () => log('[NATIVE] WS open', 'MINT'));
    wsConn._rpcWebSocket?.on?.('close', (c) => log(`[NATIVE] WS close ${c}`, 'MINT'));
    wsConn._rpcWebSocket?.on?.('error', (e) => log(`[NATIVE] WS error: ${e?.message || e}`, 'MINT'));
  } catch {}

  const handler = async (entry) => {
    try {
      if ((_seenSigs.size & 127) === 0) sweepSeen();
      const logs = entry?.logs || [];
      const sig  = entry?.signature;
      winFrames++;
      if (!Array.isArray(logs) || !logs.length || !sig) return;
      if (_seenSigs.has(sig)) return;
      _seenSigs.set(sig, Date.now());
      if (!looksLikeEarlyLogs(logs)) return;
      winMatched++;

      if (PARSE_TX_MAX_PER_MIN > 0) { if (parseBudget <= 0) return; parseBudget--; }

      const mint = await extractMintFromTx(sig);
      if (!mint) return;
      winParsed++;

      try { new PublicKey(mint); } catch { return; }

      if (DONT_TRADE_MINTS.has(mint)) {
        log(`[NATIVE] ⛔ Blocked mint (DONT_TRADE_MINTS): ${mint}`, 'REJECT');
        try { mintSetCooldown?.(mint, MINT_BACKOFF_MS); } catch {}
        return;
      }

      log(`[NATIVE] 🆕 Early signal for ${mint} (sig ${sig.slice(0, 8)}…)`, 'MINT');

      // 🔎 MintGate telemetry (non-blocking)
      try {
        const mg = globalThis._mintGateCache?.get?.(mint);
        if (mg && typeof mg.score === 'number') {
          log(`[NATIVE] 🔎 MintGate score=${mg.score.toFixed(2)} (pass=${mg.pass ? 'yes' : 'no'}) for ${mint}`, 'MINT');
        }
      } catch {}

      markRouteHint(mint, Number(process.env.HINT_ROUTE_READY_TTL_MS ?? process.env.ROUTE_READY_TTL_MS ?? 120_000));
      try { globalThis.addPoolWatch?.(mint); } catch {}
      try { globalThis.enqueueWsProbe?.(mint); } catch {}
      probeLiquidityAndBuy(mint);
    } catch (e) { log(`[NATIVE] onLogs error: ${e?.message || e}`, 'MINT'); }
  };

  if (scope === 'all') {
    const id = wsConn.onLogs('all', handler, COMMITMENT);
    _activeSubs.push({ label: 'all', id });
    log('[NATIVE] 📡 Subscribed: all', 'MINT');
  } else {
    const subs = [];
    if (TOKEN_2019) subs.push({ label: 'token-2019', id: wsConn.onLogs(TOKEN_2019, handler, COMMITMENT) });
    if (TOKEN_2022) subs.push({ label: 'token-2022', id: wsConn.onLogs(TOKEN_2022, handler, COMMITMENT) });
    if (!subs.length) {
      log('[NATIVE] ❌ No SPL-Token program ids available; falling back to all.', 'MINT');
      const id = wsConn.onLogs('all', handler, COMMITMENT);
      _activeSubs.push({ label: 'all', id });
    } else {
      _activeSubs = subs;
      log(`[NATIVE] 📡 Subscribed: ${subs.map(s => s.label + '#' + s.id).join(', ')}`, 'MINT');
    }
  }

  const cleanup = () => {
    try { for (const s of _activeSubs) wsConn.removeOnLogsListener?.(s.id); _activeSubs = []; } catch {}
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
}

try { if (ENABLED) startNativeMintListener(); } catch {}
export default { startNativeMintListener };
