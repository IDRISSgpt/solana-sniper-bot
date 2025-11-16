// File: scripts/jup-key-watch.mjs
// Purpose: Background Jupiter key monitor — tests all keys every few minutes.
// Outputs structured logs to data/jupKeyMonitor.log (append mode).
// Can be run via: pm2 start scripts/jup-key-watch.mjs --name jup-key-watch
//
// ✅ Features:
//  - Auto-reads JUP_API_KEYS from .env
//  - Tests each key with a quote request to api.jup.ag
//  - Logs timestamp, key prefix, status, result, and latency (ms)
//  - Safe for continuous loop under PM2

import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import fetch from "node-fetch";
dotenv.config();

const LOG_PATH = path.resolve(process.cwd(), "data/jupKeyMonitor.log");

// ensure data/ folder exists
try {
  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
} catch {}

const WSOL = "So11111111111111111111111111111111111111112";
const DEFAULT_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; // USDC

const BASE = process.env.JUP_BASE_URL || "https://api.jup.ag";
const QUOTE_PATH = process.env.JUP_QUOTE_PATH || "/swap/v1/quote";
const KEYS = (process.env.JUP_API_KEYS || "").split(",").map(k => k.trim()).filter(Boolean);

if (KEYS.length === 0) {
  console.error("❌ No JUP_API_KEYS found in .env");
  process.exit(1);
}

const INTERVAL_MS = Math.max(60_000, Number(process.env.JUP_WATCH_INTERVAL_MS ?? 300_000)); // default 5 min
const AMOUNT_SOL = Number(process.env.JUP_WATCH_AMOUNT_SOL ?? 0.001);
const lamports = Math.round(AMOUNT_SOL * 1e9);

function timestamp() {
  return new Date().toISOString();
}

function logLine(msg) {
  const line = `[${timestamp()}] ${msg}\n`;
  fs.appendFileSync(LOG_PATH, line);
  console.log(line.trim());
}

async function testKey(key, mint = DEFAULT_MINT) {
  const prefix = key.slice(0, 6);
  const query = new URLSearchParams({
    inputMint: WSOL,
    outputMint: mint,
    amount: lamports.toString(),
    swapMode: "ExactIn",
    onlyDirectRoutes: "false",
    restrictIntermediateTokens: "false",
    maxAccounts: "64",
    slippageBps: "2000",
  }).toString();

  const url = `${BASE}${QUOTE_PATH}?${query}`;
  const start = Date.now();
  try {
    const res = await fetch(url, { headers: { "x-api-key": key, Accept: "application/json" } });
    const ms = Date.now() - start;
    const txt = await res.text();
    let result = "UNKNOWN";
    try {
      const j = JSON.parse(txt);
      result = j.errorCode || j.error || (j.outAmount ? "OK" : "NO_OUTPUT");
    } catch {
      result = txt.slice(0, 40);
    }

    let icon = "🟢";
    if (res.status === 401 || res.status === 403) icon = "🔴";
    else if (res.status === 429) icon = "🟠";
    else if (result.includes("COULD_NOT")) icon = "⚪";

    logLine(`${icon} key=${prefix} | status=${res.status} | ${result} | ${ms}ms`);
  } catch (err) {
    logLine(`❌ key=${prefix} | ${err.message || err}`);
  }
}

async function main() {
  logLine(`🚀 Jupiter key watch started (${KEYS.length} keys, every ${INTERVAL_MS / 1000 / 60} min)`);
  while (true) {
    logLine("──────────────────────────────");
    for (const key of KEYS) {
      await testKey(key);
      await new Promise(r => setTimeout(r, 800)); // small delay between keys
    }
    logLine("──────────────────────────────");
    await new Promise(r => setTimeout(r, INTERVAL_MS));
  }
}

main().catch(e => {
  logLine(`💥 Fatal error: ${e?.message || e}`);
  process.exit(1);
});
