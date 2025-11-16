// File: bot/daemons/autoSellDaemon.mjs
import "../utils/fetch-debug.mjs";

// ============================================================
// 🔁 Heartbeat Integration (autosell daemon)
// ============================================================
import path from "path";
import { startHeartbeat } from "../utils/heartbeat.mjs";

// Heartbeat writes JSON+TXT under /data/autosell/
const label = "autosell";
const hbBase = path.resolve(process.cwd(), "data", label);
const jsonPath = path.join(hbBase, "heartbeat.json");
const txtPath = path.join(hbBase, "heartbeat.txt");

const stopHeartbeat = startHeartbeat({
  label,
  jsonPath,
  txtPath,
  intervalMs: Number(process.env.HEARTBEAT_MS ?? 60_000),
});

// Graceful cleanup
function stopHB() {
  try {
    stopHeartbeat();
  } catch {}
}
["exit", "SIGINT", "SIGTERM", "SIGHUP", "uncaughtException", "unhandledRejection"].forEach((ev) =>
  process.on(ev, stopHB)
);

// ============================================================
// Autosell daemon (dead-meme aware + manual queue + cooloffs)
// Jupiter Pro-tier ready (via jupBase + rateLimiters)
// ============================================================

import "../utils/telegramBot.mjs";
import "../utils/env.mjs";
import fs from "fs";

import { PublicKey, VersionedTransaction, Connection } from "@solana/web3.js";
import { getKeypair, sendRawTransaction as sendRawTxViaWallet, getLargestTokenAccount } from "../utils/wallet.mjs";
import { log } from "../utils/logger.mjs";
import { jFetch } from "../utils/http.mjs";
import { mapOnlyDexes as mapOnlyDexesV6 } from "../utils/jupClient.mjs";
import {
  withJupQuotaForMint,
  report429,
  isJupCooling,
  jup429Hook,
  reportNoRoute,
} from "../utils/rateLimiters.mjs";
import { ultraSwap } from "../utils/ultraClient.mjs";
import * as rpc from "../utils/rpcRouter.mjs";

// ✅ NEW: unified holdings integration
import { getHoldings } from "../utils/holdings.mjs";

import {
  executeSell,
  executeSellUnits,
  recordSellFailure,
  resetFail,
  markNotTradableCompat as markNotTradable,
  setLocked,
  incNextChunk,
  setSoldAmount,
  // ✅ keep original call-sites working:
  ensureStateForMint,
} from "../utils/autoSellREST.mjs";


const keypair = getKeypair();
const WSOL = "So11111111111111111111111111111111111111112";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const notify = (msg, opts) => {
  try {
    globalThis.sendTelegramMessage?.(msg, opts);
  } catch {}
};

const bool = (v) => {
  const s = String(v ?? "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "on";
};

/* ---------------- ENV ---------------- */
const SELL_SLIPPAGE_BPS = Number(process.env.SELL_SLIPPAGE_BPS ?? 500);
const _ONLY_DEXES_ENV = process.env.SELL_ONLY_DEXES ?? process.env.JUP_ONLY_DEXES ?? "";
const SELL_ONLY_DEXES = mapOnlyDexesV6(_ONLY_DEXES_ENV) || "";
const LOOP_MS = Number(process.env.AUTOSELL_LOOP_MS ?? 7000);
const JITTER_MS = Number(process.env.AUTOSELL_JITTER_MS ?? 1500);
const MIN_HOLD_MS = Number(process.env.MIN_HOLD_MS ?? 0);
const TP = Number(process.env.TAKE_PROFIT_PCT ?? 0);
const SL = Number(process.env.STOP_LOSS_PCT ?? -30);
const TRAIL_START = Number(process.env.TRAIL_START_PCT ?? 0);
const TRAIL_GIVE = Number(process.env.TRAIL_GIVEBACK_PCT ?? 10);
const SELL_DEAD_TTL_MIN = Number(process.env.SELL_DEAD_TTL_MIN ?? 7 * 24 * 60);
const NOT_TRADABLE_BACKOFF_MS = Number(process.env.NOT_TRADABLE_BACKOFF_MS ?? SELL_DEAD_TTL_MIN * 60_000);
const SELL_QUOTE_COOL_MS = Number(process.env.SELL_QUOTE_COOL_MS ?? 10 * 60_000);
const DS_COOL_MS = Number(process.env.DS_COOL_MS ?? 5 * 60_000);
const PRESELL_POSITIVE_CACHE_MS = Number(process.env.PRESELL_POSITIVE_CACHE_MS ?? 30_000);
const SELL_REQUIRE_ROUTE_READY = bool(
  process.env.SELL_ONLY_IF_ROUTE_READY ?? process.env.SELL_REQUIRE_ROUTE_READY ?? "false"
);
const ROUTE_READY_TTL_MS = Number(process.env.ROUTE_READY_TTL_MS ?? 30_000);
const MAX_SELL_ATTEMPTS_TOTAL = Number(process.env.MAX_SELL_ATTEMPTS_TOTAL ?? 3);
const PARK_DEAD_FOREVER = String(process.env.PARK_DEAD_FOREVER ?? "true") === "true";
const SELL_FOREVER_MS = Number(process.env.SELL_FOREVER_MS ?? 315576000000);
const SELL_ALLOW_2HOP = bool(process.env.SELL_ALLOW_2HOP ?? "true");
const SELL_TRY_ULTRA_ON_NO_ROUTE = bool(process.env.SELL_TRY_ULTRA_ON_NO_ROUTE ?? "true");
const SELL_MANUAL_IGNORE_PARKED = bool(process.env.SELL_MANUAL_IGNORE_PARKED ?? "true");
const EXIT_PROBE_FRACTION = Math.max(0, Number(process.env.EXIT_PROBE_FRACTION ?? 0));
const EXIT_PROBE_BACKOFF_MS = Number(process.env.EXIT_PROBE_BACKOFF_MS ?? NOT_TRADABLE_BACKOFF_MS);
const MAX_SELL_IMPACT_PCT = Number(process.env.MAX_SELL_IMPACT_PCT ?? 70);
const NO_JUPITER = bool(process.env.NO_JUPITER ?? "false");
const AUTO_START = bool(process.env.AUTOSELL_AUTOSTART ?? "true");
const ALLOW_SELL = bool(process.env.ALLOW_SELL ?? "1");
const DRY_RUN = bool(process.env.DRY_RUN ?? "0");
const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS ?? 10000);
const DS_TIMEOUT_MS = Number(process.env.DS_TIMEOUT_MS ?? 2500);
const JUP_QUOTE_TIMEOUT_MS = Number(process.env.JUP_QUOTE_TIMEOUT_MS ?? 800);
const SELL_CHUNK_PCTS = (process.env.SELL_CHUNK_PCTS || "100,75,50,25,10,5,2,1")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0);
const COMMIT = String(process.env.RPC_COMMITMENT ?? process.env.COMMITMENT ?? "confirmed").toLowerCase();
let conn = rpc.getPrimaryConnection?.(COMMIT) || rpc.getConnection?.(COMMIT);
if (!conn) {
  const { Connection, clusterApiUrl } = await import("@solana/web3.js");
  conn = new Connection(process.env.RPC_URL || clusterApiUrl("mainnet-beta"), COMMIT);
}
const DEBUG_AUTOSELL = bool(process.env.DEBUG_AUTOSELL ?? "1");
const SELL_FORCE_NOW = (process.env.SELL_FORCE_NOW ?? "").trim();
const SELL_FORCE_BYPASS = bool(process.env.SELL_FORCE_BYPASS ?? "0");
const LOCK_TIMEOUT_MS = Number(process.env.LOCK_TIMEOUT_MS ?? 5 * 60 * 1000);
const MAX_POSITIONS_PER_TICK = Number(process.env.MAX_POSITIONS_PER_TICK ?? 0);
const SLEEP_BETWEEN_MINTS_MS = Number(process.env.SLEEP_BETWEEN_MINTS_MS ?? 0);

/* ---------------- Storage ---------------- */
const DATA_DIR = path.resolve("./data");
const TRADES_FILE = path.join(DATA_DIR, "trades.json");
const LOCKS_FILE = path.join(DATA_DIR, "sellLocks.json");
const BACKOFF_FILE = path.join(DATA_DIR, "notTradable.json");
const SELL_STATE_FILE = path.join(DATA_DIR, "sellState.json");
const HOLDINGS_FILE = path.join(DATA_DIR, "holdings.json");
const QUEUE_FILE = path.join(DATA_DIR, "sellQueue.json");
// ✅ NEW: parked/dead review list (persisted subset for visibility)
const PARKED_FILE = path.join(DATA_DIR, "parked.json");

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const readJSON = (p, fb) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fb;
  }
};
const writeJSON = (p, v) => {
  try {
    fs.writeFileSync(p, JSON.stringify(v, null, 2));
  } catch (e) {
    log(`[AUTOSELL] writeJSON ${p} err ${e?.message || e}`, "SELL");
  }
};

const NOT_TRADABLE = readJSON(BACKOFF_FILE, {});
const SELL_STATE = readJSON(SELL_STATE_FILE, {});
function saveSellState() {
  writeJSON(SELL_STATE_FILE, SELL_STATE);
}

/* ---------------- Positions helpers (patched) ---------------- */
async function loadPositions() {
  try {
    const live = await getHoldings();
    if (Array.isArray(live) && live.length > 0) {
      const valid = live
        .filter((x) => Number(x.amount ?? x.balanceUi ?? 0) > 0)
        .map((x) => ({
          mint: x.mint,
          timestamp: x.buyTimestamp ?? 0,
          balanceUi: x.amount ?? x.balanceUi ?? 0,
          buyPrice: x.buyPrice ?? 0,
          symbol: x.symbol ?? "",
        }));
      if (valid.length > 0) {
        log(`[AUTOSELL] Loaded ${valid.length} live holdings from getHoldings()`, "SELL");
        return valid;
      }
    }
  } catch (e) {
    log(`[AUTOSELL] getHoldings() failed: ${e?.message || e}`, "SELL");
  }

  const trades = readJSON(TRADES_FILE, []);
  const positions = Array.isArray(trades) ? trades.filter((t) => t?.mint || t?.tokenMint) : [];
  if (positions.length > 0) return positions;

  const holdings = readJSON(HOLDINGS_FILE, {});
  const out = [];
  for (const [mint, v] of Object.entries(holdings || {})) {
    let raw = v?.balanceRaw ?? v?.balance ?? v?.raw ?? "0";
    try {
      raw = String(raw);
    } catch {}
    if (!raw || raw === "0") continue;
    out.push({ mint, timestamp: 0 });
  }
  if (out.length && DEBUG_AUTOSELL)
    log(`[AUTOSELL] Using holdings.json fallback, mints=${out.length}`, "SELL");
  return out;
}

/* ---------------- NEW: Durable manual sell queue ---------------- */
let _q = readJSON(QUEUE_FILE, []); // [{mint, fraction, source, queuedAt, tries, lastError}]
const persistQ = () => writeJSON(QUEUE_FILE, _q);

function _isBase58Mint(s) {
  try { return !!new PublicKey(String(s).trim()).toBase58(); } catch { return false; }
}
function _clamp01(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return 1;
  if (x > 1.0001) return 1;
  if (x <= 0) return 1;
  return x;
}

/**
 * Enqueue a manual sell. Used by Telegram (/sell) and can be called by other modules.
 * @param {string} mint - base58 token mint
 * @param {number} fraction - 0..1 (1 == sell all)
 * @param {string} source - tag for logs
 */
export function enqueueSell(mint, fraction = 1, source = 'manual') {
  const m = String(mint || '').trim();
  if (!_isBase58Mint(m)) return false;
  const f = _clamp01(fraction);
  _q.push({ mint: m, fraction: f, source, queuedAt: Date.now(), tries: 0, lastError: null });
  persistQ();
  notify(`🧾 Queued sell of ${Math.round(f*100)}% for <code>${m}</code> (${source})`, { parse_mode: 'HTML' });
  log(`[AUTOSELL] queued manual sell mint=${m} fraction=${f} source=${source}`,'SELL');
  return true;
}

// Expose globally so telegramBot.mjs can call it.
globalThis.enqueueSell ??= enqueueSell;

/**
 * Synchronous helper for REST bridge: sell immediately (no queue).
 * Accepts {sellAll:true} or {sellPct:25}.
 */
export async function sellNow(mint, opts = {}) {
  try {
    const m = new PublicKey(String(mint || '').trim()).toBase58();
    const sellAll = !!opts.sellAll;
    const sellPct = Number(opts.get?.sellPct ?? opts.sellPct ?? (sellAll ? 100 : NaN));
    const fraction = sellAll ? 1 : (Number.isFinite(sellPct) ? Math.max(0, Math.min(100, sellPct))/100 : 1);

    if (!ALLOW_SELL) return { error: 'ALLOW_SELL=0' };

    const gate = await preSellCheck(m);
    if (!gate.ok) return { error: gate.reason };

    const res = await executeSell(m, fraction, 'sellNow');
    if (res?.ok) {
      notify(`✅ Sold ${Math.round(fraction*100)}% of <code>${m}</code> via ${res.venue}\nTX: https://solscan.io/tx/${res.txid}`, { parse_mode: 'HTML' });
      return { ok: true, txid: res.txid, via: res.venue };
    }
    // Record final failure
    recordSellFailure(m, 'sellNow', res?.reason || 'FAIL');
    return { error: res?.reason || 'FAIL' };
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

// ============================================================
// 🧠 Safe Fallback for preSellCheck()
// ============================================================
async function preSellCheck(mint) {
  try {
    // Try importing on demand to keep compat with old versions
    const mod = await import("../utils/autoSellREST.mjs");
    if (typeof mod.preSellCheck === "function") {
      return await mod.preSellCheck(mint);
    }
  } catch (e) {
    // ignore import failure
  }

  // Fallback logic: always allow, for compatibility
  return { ok: true, reason: "fallback_allow" };
}

async function _processManualQueueOnce() {
  if (!_q.length) return;
  const item = _q[0];
  const { mint, fraction, source } = item;

  // Parked / backoff?
  if (NOT_TRADABLE[mint] && Date.now() < Number(NOT_TRADABLE[mint])) {
    if (!SELL_MANUAL_IGNORE_PARKED) {
      item.lastError = 'PARKED';
      item.tries += 1;
      // push to back and wait for park expiry
      _q.push(_q.shift()); persistQ();
      return;
    } else {
      log(`[AUTOSELL] manual queue bypassing PARKED for ${mint}`,'SELL');
    }
  }
  try {
    const gate = await preSellCheck(mint);
    if (!gate.ok) {
      item.lastError = gate.reason; item.tries += 1;
      _q.push(_q.shift()); persistQ();
      return;
    }

    const res = await executeSell(mint, fraction, source || 'manual');
    if (res?.ok) {
      resetFail(mint);
      notify(`✅ Manual sell executed\nMint: <code>${mint}</code>\nTX: https://solscan.io/tx/${res.txid}\nVia: ${res.venue}`, { parse_mode: 'HTML' });
      log(`[AUTOSELL] manual sell ok mint=${mint} via=${res.venue} tx=${res.txid}`,'SELL');
      _q.shift(); persistQ();
    } else {
      const reason = res?.reason || 'FAIL';
      item.lastError = reason;
      item.tries += 1;

      if (reason === 'NO_ROUTE' || reason === 'IMPACT_GT_CAP') {
        const now = Date.now();
        _quoteFailUntil.set(mint, now + SELL_QUOTE_COOL_MS);
        markNotTradable(mint, reason, NOT_TRADABLE_BACKOFF_MS);
      }
      // Record failure & maybe park forever
      const parked = recordSellFailure(mint, 'manual', reason);
      if (parked) notify(`🚫 Parked <code>${mint}</code> after repeated failures.`, { parse_mode: 'HTML' });

      _q.push(_q.shift()); persistQ();
      notify(`❌ Manual sell failed for <code>${mint}</code>\nReason: ${reason}`, { parse_mode: 'HTML' });
      log(`[AUTOSELL] manual sell failed mint=${mint} reason=${reason}`,'SELL');
    }
  } catch (e) {
    item.lastError = String(e?.message || e);
    item.tries += 1;
    _q.push(_q.shift()); persistQ();
    log(`[AUTOSELL] manual queue error mint=${mint} err=${item.lastError}`,'SELL');
  }
}

/* ---------------- Force override ---------------- */
async function maybeForceNowOnce() {
  if (!SELL_FORCE_NOW) return;
  const [mint, fracStr] = SELL_FORCE_NOW.split(':');
  if (!mint) return;
  const fraction = Math.max(0, Math.min(1, Number(fracStr ?? '1')));
  try {
    if (!SELL_FORCE_BYPASS) {
      const gate = await preSellCheck(mint);
      if (!gate.ok) {
        log(`[AUTOSELL] FORCE gated out ${mint} reason=${gate.reason}`,'SELL');
        return;
      }
    } else {
      log(`[AUTOSELL] FORCE bypass gates for ${mint} fraction=${fraction}`,'SELL');
    }
    const res = await executeSell(mint, fraction || 1, 'force');
    if (res?.ok) {
      resetFail(mint);
      log(`[AUTOSELL] FORCE sold ${mint} units=${res.units} tx=${res.txid} via=${res.venue}`,'SELL');
    } else {
      recordSellFailure(mint, 'force', res?.reason || 'FAIL');
      log(`[AUTOSELL] FORCE sell failed ${mint} reason=${res?.reason || 'FAIL'}`,'SELL');
    }
  } catch (e) {
    log(`[AUTOSELL] FORCE error ${mint} ${String(e?.message||e)}`,'SELL');
  }
}

/* ---------------- Gate Dump ---------------- */
function dumpGates() {
  const gates = {
    wallet: keypair.publicKey.toBase58(),
    DRY_RUN, ALLOW_SELL, AUTOSELL_ENABLED: bool(process.env.AUTOSELL_ENABLED ?? 'true'),
    SELL_SLIPPAGE_BPS, MAX_SELL_IMPACT_PCT, SELL_ONLY_DEXES,
    LOOP_MS, JITTER_MS, MIN_HOLD_MS,
    EXIT_PROBE_FRACTION, EXIT_PROBE_BACKOFF_MS,
    NO_JUPITER, COMMIT,
    SELL_CHUNK_PCTS,
    TRAIL_START, TRAIL_GIVE, TP, SL,
    DEBUG_AUTOSELL, LOCK_TIMEOUT_MS,
    SELL_FORCE_NOW, SELL_FORCE_BYPASS,
    MAX_POSITIONS_PER_TICK, SLEEP_BETWEEN_MINTS_MS,
    // Hygiene + policy
    SELL_DEAD_TTL_MIN, SELL_QUOTE_COOL_MS, DS_COOL_MS, PRESELL_POSITIVE_CACHE_MS,
    SELL_REQUIRE_ROUTE_READY, ROUTE_READY_TTL_MS,
    SELL_ALLOW_2HOP,
    SELL_TRY_ULTRA_ON_NO_ROUTE,
    SELL_MANUAL_IGNORE_PARKED,
    // New policy knobs
    MAX_SELL_ATTEMPTS_TOTAL, PARK_DEAD_FOREVER, SELL_FOREVER_MS, DS_TIMEOUT_MS, JUP_QUOTE_TIMEOUT_MS,
  };
  log(`[AUTOSELL] Gates: ${JSON.stringify(gates)}`,'SELL');
}

/* ---------------- Main Loop (patched to skip parked/dead mints + cooldowns) ---------------- */
const _mintCoolUntil = new Map(); // mint -> next allowed timestamp
const MINT_COOL_MS = Number(process.env.AUTOSELL_MINT_COOL_MS ?? 10 * 60_000);

export function startAutoSellDaemon() {
  if (!bool(process.env.AUTOSELL_ENABLED ?? 'true')) return;
  dumpGates();
  log(`[AUTOSELL] Daemon started wallet=${keypair.publicKey.toBase58()} DRY_RUN=${DRY_RUN}`, 'SELL');

  maybeForceNowOnce().catch(() => {});

  const Q_TICK_MS = Math.max(1500, Math.min(5000, Number(process.env.AUTOSELL_QUEUE_TICK_MS ?? 2000)));
  setInterval(() => { _processManualQueueOnce().catch(() => {}); }, Q_TICK_MS);

  setInterval(async () => {
    try {
      const locksFile = readJSON(LOCKS_FILE, {});
      // ✅ bugfix: loadPositions is async → await it
      const positions = await loadPositions();

      // 🩵 NEW: filter parked/dead and persist review list to data/parked.json
      const parkedList = [];
      const filtered = positions.filter((t) => {
        const mint = t.mint || t.tokenMint;
        if (!mint) return false;
        const s = SELL_STATE[mint] || {};
        const reason = String(s.reason || "").toUpperCase();
        const isDead = reason.includes("JUP_NO_ROUTE") || reason.includes("SKIP_DEAD") || reason.includes("DEAD");
        const isParked = s.parked || s.status === "parked" || reason.includes("PARKED");
        const isQuarantined = (NOT_TRADABLE[mint] && Date.now() < Number(NOT_TRADABLE[mint]));
        if (isDead || isParked || isQuarantined) {
          parkedList.push({
            mint,
            status: isDead ? "dead" : (isParked ? "parked" : "quarantined"),
            reason: s.reason || (isQuarantined ? "NOT_TRADABLE_COOL" : "unknown"),
            until: isQuarantined ? Number(NOT_TRADABLE[mint]) : null,
            ts: Date.now(),
          });
          if (DEBUG_AUTOSELL) log(`[AUTOSELL] 💤 skip parked/dead ${mint}`, "SELL");
          return false;
        }
        return true;
      });
      // Write parked/dead snapshot for review (non-destructive)
      try {
        const prev = readJSON(PARKED_FILE, []);
        // keep last 500 for sanity; append new
        const merged = [...prev, ...parkedList].slice(-500);
        writeJSON(PARKED_FILE, merged);
      } catch {}

      if (DEBUG_AUTOSELL)
        log(`[AUTOSELL] filtered=${filtered.length}/${positions.length} tradable`, "SELL");

      const maxN = (MAX_POSITIONS_PER_TICK && MAX_POSITIONS_PER_TICK > 0)
        ? Math.min(MAX_POSITIONS_PER_TICK, filtered.length)
        : filtered.length;

      for (let i = 0; i < maxN; i++) {
        const t = filtered[i];
        const mint = t.mint || t.tokenMint;
        if (!mint) continue;

        const now = Date.now();
        if (_mintCoolUntil.get(mint) && now < _mintCoolUntil.get(mint)) continue;
        if (NOT_TRADABLE[mint] && now < Number(NOT_TRADABLE[mint])) continue;

        const state = SELL_STATE[mint];
        if (state?.parked || state?.status === 'parked') continue;
        if (locksFile[mint]) continue;

        // enforce cooldown after any attempt
        _mintCoolUntil.set(mint, now + MINT_COOL_MS);

        if (SLEEP_BETWEEN_MINTS_MS > 0) await sleep(SLEEP_BETWEEN_MINTS_MS);

        // on-chain balance check (late)
        const acct = await getLargestTokenAccount(keypair.publicKey, mint).catch(() => null);
        if (!acct) continue;
        const bal = BigInt(acct.account.data.parsed.info.tokenAmount.amount);
        if (bal <= 0n) continue;

        const s = ensureStateForMint(mint, bal);
        if (s.locked && s.lockAt && (now - Number(s.lockAt)) > LOCK_TIMEOUT_MS) {
          log(`[AUTOSELL] 🔓 Auto-unlock ${mint} after ${LOCK_TIMEOUT_MS}ms`, 'SELL');
          setLocked(mint, false);
        }
        if (s.locked) continue;

        const gate = await preSellCheck(mint);
        if (!gate.ok) {
          if (DEBUG_AUTOSELL) log(`[AUTOSELL] gate skip ${mint} reason=${gate.reason}`, 'SELL');
          continue;
        }

        setLocked(mint, true);
        try {
          const initialBalance = BigInt(s.initialBalance || bal.toString());
          let soldAmount = BigInt(s.soldAmount || '0');
          const nextChunk = s.nextChunkIdx || 0;

          if (soldAmount >= initialBalance || nextChunk >= SELL_CHUNK_PCTS.length) {
            if (DEBUG_AUTOSELL)
              log(`[AUTOSELL] done ${mint} sold=${soldAmount}/${initialBalance} chunks=${nextChunk}/${SELL_CHUNK_PCTS.length}`, 'SELL');
            setLocked(mint, false);
            continue;
          }

          const age = now - (t.buyTimestamp || t.timestamp || 0);
          if (age < MIN_HOLD_MS) {
            if (DEBUG_AUTOSELL)
              log(`[AUTOSELL] ⏱️ skipping ${mint} (age ${Math.floor(age/1000)}s < hold ${Math.floor(MIN_HOLD_MS/1000)}s)`, "SELL");
            setLocked(mint, false);
            continue;
          } 

          const chunkPct = Number(SELL_CHUNK_PCTS[nextChunk] || 100) / 100.0;
          const targetCumulative = (initialBalance * BigInt(Math.floor(chunkPct * 10000))) / 10000n;
          let chunkToSell = targetCumulative > soldAmount ? (targetCumulative - soldAmount) : 0n;
          if (chunkToSell <= 0n) { incNextChunk(mint); setLocked(mint, false); continue; }
          if (chunkToSell > bal) chunkToSell = bal;

          log(`[AUTOSELL] ${mint} selling units=${chunkToSell} (chunk=${SELL_CHUNK_PCTS[nextChunk]}%)`, 'SELL');
          const sellRes = await executeSellUnits(mint, chunkToSell, 'stage');
          if (!sellRes?.ok) {
            const reason = sellRes?.reason || 'FAIL';
            log(`[AUTOSELL] ${mint} chunk sell failed ${reason}`, 'SELL');
            if (reason === 'NO_ROUTE' || reason === 'IMPACT_GT_CAP') {
              const now2 = Date.now();
              _quoteFailUntil.set(mint, now2 + SELL_QUOTE_COOL_MS);
              markNotTradable(mint, reason, NOT_TRADABLE_BACKOFF_MS);
            }
            recordSellFailure(mint, 'stage', reason);
            setLocked(mint, false);
            await sleep(Math.min(Math.max(2000, EXIT_PROBE_BACKOFF_MS / 4), 15000));
            continue;
          }

          const unitsSold = BigInt(sellRes.units || '0');
          soldAmount += unitsSold;
          setSoldAmount(mint, soldAmount);
          incNextChunk(mint);
          resetFail(mint);
          log(`[AUTOSELL] ${mint} chunk sold ok units=${unitsSold} tx=${sellRes.txid} via=${sellRes.venue}`, 'SELL');

          // ✅ PnL record (using WSOL output estimate)
          try {
            const solOut = Number(sellRes.amountOut ?? 0);
            const recordPNL = await import('../utils/pnlTracker.mjs');
            if (solOut > 0) recordPNL.recordSell({ mint, amountSol: solOut, txid: sellRes.txid });
          } catch(e) {
            log(`[AUTOSELL] pnlTracker recordSell error ${e?.message}`, 'SELL');
          }

          // ✅ Reduce holdings balance
          try {
            const holdings = JSON.parse(fs.readFileSync(HOLDINGS_FILE, 'utf8'));
            const h = holdings[mint];
            if (h) {
              const decUnits = Number(sellRes.unitsUi ?? 0);
              h.balanceUi = Math.max(0, Number(h.balanceUi) - decUnits);
              if (h.balanceUi <= 0) { h.balanceRaw = "0"; }
              h.lastUpdated = new Date().toISOString();
              fs.writeFileSync(HOLDINGS_FILE, JSON.stringify(holdings, null, 2));
            }
          } catch(e) {
            log(`[AUTOSELL] holdings reduce error ${e?.message}`, 'SELL');
          }

        } catch (e) {
          log(`[AUTOSELL] loop err (mint=${mint}): ${e?.message || e}`, 'SELL');
        } finally {
          setLocked(mint, false);
        }
      } // end for loop
    } catch (e) {
      log(`[AUTOSELL] loop err: ${e?.message || e}`, 'SELL');
    }
  }, Math.max(1000, LOOP_MS) + Math.floor(Math.random() * Math.max(0, JITTER_MS)));
}

// ============================================================
// 🔁 Integration: ExitEngine autosell tick
// ============================================================
try {
  const exitEngine = await import('../trading/exitEngine.mjs');
  const exitTick = exitEngine.default?.tick ?? exitEngine.tick;

  // Force boot log + initial tick call
  if (typeof exitTick === 'function') {
    log('[AUTOSELL] initializing exitEngine manually…', 'SELL');
    // Fire one tick immediately, then every 15s
    await exitTick().catch(() => {});
    setInterval(() => exitTick().catch(() => {}), 15000);
    log('[AUTOSELL] integrated exitEngine tick every 15s', 'SELL');
  } else {
    log('[AUTOSELL] ⚠️ exitEngine.tick not found or not a function', 'SELL');
  }
} catch (e) {
  log(`[AUTOSELL] ⚠️ exitEngine integration failed: ${e.message}`, 'SELL');
}

if (bool(process.env.AUTOSELL_ENABLED ?? 'true') && (process.env.NODE_OPTIONS ?? '').indexOf('--test') === -1) {
  // Auto-start on import if configured (previous behavior)
  if (AUTO_START) startAutoSellDaemon();
}

// ============================================================
// 🩵 NEW: Idle-cycle heartbeat (visibility logger)
// ============================================================
const CYCLE_MS = Number(process.env.AUTOSELL_CYCLE_LOG_MS ?? 600000); // 10 min default
setInterval(() => {
  try {
    const holdings = readJSON(HOLDINGS_FILE, {});
    const q = readJSON(QUEUE_FILE, []);
    const holdingsCount = Object.keys(holdings || {}).length;
    const queued = Array.isArray(q) ? q.length : 0;
    log(
      `[autoSellDaemon] ♻️ idle-cycle | holdings=${holdingsCount} | active=${queued} | ts=${new Date().toISOString()}`,
      "SELL"
    );
  } catch (e) {
    log(`[autoSellDaemon] heartbeat error: ${e?.message || e}`, "SELL");
  }
}, CYCLE_MS);
