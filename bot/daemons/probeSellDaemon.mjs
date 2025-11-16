// File: bot/daemons/probeSellDaemon.mjs
// Purpose: After a probe-buy, try an immediate small sell to confirm exitability
// Result is stored in data/probeSellSignals.json for autoBuy/exitEngine to read.

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

import dotenv from "dotenv";
dotenv.config();

import { log } from "../utils/logger.mjs";
import { quoteAndSwapV6 } from "../utils/jupiterV6.mjs";
import symbols from "../utils/symbols.mjs";
import { sleep } from "../utils/timing.mjs";

// ────────────────────────────────────────────────
// WSOL constant resolution with fallback
// ────────────────────────────────────────────────
const WSOL =
  symbols?.WSOL ||
  symbols?.WSOL_MINT ||
  "So11111111111111111111111111111111111111112";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_ROOT = process.env.DATA_DIR || path.join(__dirname, "../../data");
const QUEUE_FILE = path.join(DATA_ROOT, "probeBuys.json");
const SIGNAL_FILE = path.join(DATA_ROOT, "probeSellSignals.json");

// ────────────────────────────────────────────────
// File helpers
// ────────────────────────────────────────────────
function loadQueue() {
  try {
    return JSON.parse(fs.readFileSync(QUEUE_FILE, "utf8"));
  } catch {
    return [];
  }
}

function saveQueue(arr) {
  try {
    fs.writeFileSync(QUEUE_FILE, JSON.stringify(arr, null, 2));
  } catch {}
}

function loadSignals() {
  try {
    return JSON.parse(fs.readFileSync(SIGNAL_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveSignals(obj) {
  try {
    fs.writeFileSync(SIGNAL_FILE, JSON.stringify(obj, null, 2));
  } catch {}
}

// ────────────────────────────────────────────────
// Probe-sell executor (bidirectional test)
// ────────────────────────────────────────────────
async function tryProbeSell(entry) {
  const { mint, amountLamports } = entry;
  const signals = loadSignals();

  log(
    `[probeSell] Attempting sell test for ${mint} (${amountLamports / 1e9} SOL)`,
    "PROBE"
  );

  let result;
  let errMsg = null;

  try {
    // Attempt token → WSOL
    result = await quoteAndSwapV6({
      inMint: mint,
      outMint: WSOL,
      amount: amountLamports,
      slippageBps: Number(process.env.PROBE_SELL_SLIPPAGE_BPS ?? 800),
    });
  } catch (e) {
    errMsg = e.message || String(e);
    log(`[probeSell] ⚠️ primary route error: ${errMsg}`, "PROBE");
  }

  const failed =
    !result?.txid ||
    !result?.ok ||
    /400|NO_ROUTE|quote|not tradable/i.test(result?.error || errMsg || "");

  // Reverse attempt if failed
  if (failed) {
    log(`[probeSell] ⏩ Retrying reverse route WSOL→${mint}`, "PROBE");
    try {
      result = await quoteAndSwapV6({
        inMint: WSOL,
        outMint: mint,
        amount: amountLamports,
        slippageBps: Number(process.env.PROBE_SELL_SLIPPAGE_BPS ?? 800),
      });
    } catch (e2) {
      log(`[probeSell] ❌ reverse route error: ${e2.message}`, "PROBE");
    }
  }

  if (result?.txid) {
    log(`[probeSell] ✅ SELLABLE mint=${mint} tx=${result.txid}`, "PROBE");
    signals[mint] = {
      ok: true,
      ts: Date.now(),
      txid: result.txid,
      note: "probe sell success",
    };
  } else {
    log(`[probeSell] ❌ NO_ROUTE mint=${mint}`, "PROBE");
    signals[mint] = {
      ok: false,
      ts: Date.now(),
      note: "no-route",
      error: errMsg || result?.error || "unknown",
    };
  }

  saveSignals(signals);
}

// ────────────────────────────────────────────────
// Main loop
// ────────────────────────────────────────────────
async function mainLoop() {
  log(`[probeSell] 🟢 Daemon started`, "INIT");

  while (true) {
    let q = loadQueue();
    if (q.length > 0) {
      const entry = q.shift();
      saveQueue(q);
      await tryProbeSell(entry);
    }
    await sleep(1500);
  }
}

mainLoop().catch((e) => log(`[probeSell] FATAL: ${e.stack || e}`, "FATAL"));
