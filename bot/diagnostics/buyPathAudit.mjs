// File: bot/diagnostics/buyPathAudit.mjs
// ===============================================================
// Stage 4 — Buy Path Audit (Execution-Aware Diagnostics Layer)
// Writes structured buy attempt traces for GPT Agent analysis.
// Safe: Observation-only. Does NOT influence buy decisions.
// ===============================================================

import fs from "fs";
import path from "path";

const BASE = path.resolve(process.cwd(), "data", "doctor");
const LOG_FILE = path.join(BASE, "buy-path-audit.log");
const JSON_FILE = path.join(BASE, "buy-path-audit.json");

try { fs.mkdirSync(BASE, { recursive: true }); } catch {}

// Per-event JSON storage (1 file per event)
const OUT_DIR = path.resolve(process.cwd(), "data", "diagnostics", "buy-audit");
try { fs.mkdirSync(OUT_DIR, { recursive: true }); } catch {}

// File references for static diagnostics (used by doctor & agent)
const FILE_AUTOBUY = path.resolve(process.cwd(), "bot", "utils", "autoBuyREST.mjs");
const FILE_JUPV6   = path.resolve(process.cwd(), "bot", "utils", "jupiterV6.mjs");

function readFileSafe(p) {
  try { return fs.readFileSync(p, "utf8"); }
  catch { return ""; }
}

// ---------------------------------------------------------------
// Base writer: writes one JSON snapshot (used internally)
// ---------------------------------------------------------------
export function recordBuyAudit(event) {
  const ts = Date.now();
  const file = path.join(OUT_DIR, `${ts}.json`);
  try { fs.writeFileSync(file, JSON.stringify(event, null, 2)); }
  catch (err) { console.error("[buyPathAudit] snapshot write failed:", err); }
}

// ---------------------------------------------------------------
// Static Structural Check
// Verifies:
//  - autoBuyREST calls quoteAndSwapV6 or quoteAndSwapV6_wrapper
//  - jupiterV6 exports quoteAndSwapV6
//  - sendTx is present
// ---------------------------------------------------------------
export async function auditBuyPathStatic() {
  const autoBuySrc = readFileSafe(FILE_AUTOBUY);
  const jupV6Src   = readFileSafe(FILE_JUPV6);

  const refsQuoteAndSwap = /quoteAndSwapV6(_wrapper)?\s*\(/.test(autoBuySrc);

  let exportKeys = [];
  let hasExport = false;
  try {
    const mod = await import(FILE_JUPV6 + "?audit=" + Date.now());
    exportKeys = Object.keys(mod || {});
    hasExport = typeof mod.quoteAndSwapV6 === "function";
  } catch (e) {
    exportKeys = ["LOAD_FAILED:" + String(e?.message || e)];
  }

  const sendTxPresent =
    /sendTx\s*\(/.test(jupV6Src) ||
    /from\s+["']\.\/sendTx\.mjs["']/.test(jupV6Src);

  const ok = refsQuoteAndSwap && hasExport && sendTxPresent;

  const result = {
    type: "static-check",
    ts: new Date().toISOString(),
    ok,
    refsQuoteAndSwap,
    hasExportQuoteAndSwapV6: hasExport,
    jupV6Exports: exportKeys,
    sendTxPresent
  };

  recordBuyAudit(result);
  return result;
}

// ---------------------------------------------------------------
// S1 High-Level Semantic Events
// We write *one event per major buy decision milestone*:
//   ATTEMPT_BEGIN
//   LP_SCALE
//   MOMENTUM
//   MINT_GATE
//   STRATEGY_PLAN
//   SUCCESS / SKIP / FAIL
// ---------------------------------------------------------------
export function recordBuyAuditEvent(type, fields = {}) {
  const event = {
    ts: new Date().toISOString(),
    type,                 // semantic stage label
    ...fields
  };

  // Write pretty per-event JSON snapshot
  recordBuyAudit(event);

  try {
    // Append to rolling .log for tail -f
    fs.appendFileSync(LOG_FILE, JSON.stringify(event) + "\n");

    // Maintain 500-entry rolling JSON history
    let arr = [];
    try { arr = JSON.parse(fs.readFileSync(JSON_FILE, "utf8")); } catch {}
    if (!Array.isArray(arr)) arr = [];
    arr.push(event);
    if (arr.length > 500) arr = arr.slice(-500);
    fs.writeFileSync(JSON_FILE, JSON.stringify(arr, null, 2));
  } catch (err) {
    console.error("[buyPathAudit] write failed:", err);
  }
}

// Legacy compatibility — autoBuyREST already calls this name
export const recordBuyAuditAttempt = recordBuyAuditEvent;

// ---------------------------------------------------------------
// CLI usage: Run static check
// ---------------------------------------------------------------
if (import.meta.url === `file://${process.argv[1]}`) {
  auditBuyPathStatic()
    .then(r => { console.log(JSON.stringify(r, null, 2)); process.exit(0); })
    .catch(e => { console.error(e); process.exit(1); });
}
