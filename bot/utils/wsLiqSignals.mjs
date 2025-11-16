// File: bot/utils/wsLiqSignals.mjs

import fs from "fs";
import path from "path";

const WS_LIQ_FILE = path.resolve(process.cwd(), "data", "wsLiqSignals.json");

// Global map (cached once, updated incrementally)
globalThis._wsLiqSignals = globalThis._wsLiqSignals || new Map();

export function loadWsLiqSignals() {
  try {
    if (!fs.existsSync(WS_LIQ_FILE)) return;
    const raw = fs.readFileSync(WS_LIQ_FILE, "utf8");
    const arr = JSON.parse(raw || "[]");
    if (Array.isArray(arr)) {
      for (const e of arr) {
        if (e?.mint && Number(e?.lp) > 0) {
          globalThis._wsLiqSignals.set(e.mint, Number(e.lp));
        }
      }
    }
  } catch (e) {
    console.log(`[wsLiqSignals] load failed: ${e.message}`);
  }
}

export function updateWsLiqSignal(mint, lp) {
  try {
    if (!mint || !Number.isFinite(lp)) return;
    globalThis._wsLiqSignals.set(mint, Number(lp));
    // Do not write every time — ws probe handles disk writes.
  } catch {}
}

// Load once on import
loadWsLiqSignals();
