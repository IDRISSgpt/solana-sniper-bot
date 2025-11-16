// File: bot/diagnostics/decisionTrace.mjs
// Structured Buy/Sell Decision Trace Logger (Stage 1 of Elite Diagnostics)
// Writes deterministic reason codes for every buy/skip/sell decision.
//
// Output:
//   data/doctor/decision-trace.json (rolling window)
//
// Usage:
//   import { traceBuyDecision, traceSellDecision } from "../diagnostics/decisionTrace.mjs";
//   traceBuyDecision({ mint, reason, details });
//   traceSellDecision({ mint, reason, details });

import fs from "fs";
import path from "path";

const BASE = path.resolve(process.cwd(), "data", "doctor");
const TRACE_FILE = path.join(BASE, "decision-trace.json");

// Ensure directory
try { fs.mkdirSync(BASE, { recursive: true }); } catch (e) {}

// In-memory rolling buffer (kept to 500 entries)
let buffer = [];

// Load existing trace if present
try {
  if (fs.existsSync(TRACE_FILE)) {
    const raw = fs.readFileSync(TRACE_FILE, "utf8");
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) buffer = arr;
  }
} catch (err) {
  console.error("[decisionTrace] failed to load existing trace:", String(err).slice(0,200));
}

function write() {
  try {
    fs.writeFileSync(TRACE_FILE, JSON.stringify(buffer.slice(-500), null, 2));
  } catch (err) {
    console.error("[decisionTrace] failed to write trace:", String(err).slice(0,200));
  }
}

function traceBuyDecision({ mint, reason, details = {} }) {
  const entry = {
    type: "BUY_DECISION",
    ts: new Date().toISOString(),
    mint,
    reason,       // e.g. LP_TOO_LOW, JUP_NO_ROUTE, MINT_SCORE_FAIL, OK_BUY_EXECUTE
    details       // numeric values, thresholds, LP sources, slippage used, etc.
  };
  buffer.push(entry);
  write();
  return entry;
}

function traceSellDecision({ mint, reason, details = {} }) {
  const entry = {
    type: "SELL_DECISION",
    ts: new Date().toISOString(),
    mint,
    reason,      // e.g. TP_HIT, SL_HIT, NO_ROUTE_EXIT_FAIL, RAW_SWAP_FAIL, OK_SELL_EXECUTE
    details
  };
  buffer.push(entry);
  write();
  return entry;
}

export {
  traceBuyDecision,
  traceSellDecision
};
