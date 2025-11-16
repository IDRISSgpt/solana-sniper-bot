// ──────────────────────────────────────────────────────────────────────────────
// File: scripts/test-momentum.mjs
// Purpose: Manual tester for bot/utils/momentumGate.mjs
// -----------------------------------------------------------------------------
import dotenv from "dotenv";
dotenv.config();

import { checkMomentum } from "../bot/utils/momentumGate.mjs";
import { log } from "../bot/utils/logger.mjs";

function safeNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

async function main() {
  const mint = process.argv[2];
  if (!mint) {
    console.error("❌ Usage: node -r dotenv/config scripts/test-momentum.mjs <mint>");
    process.exit(1);
  }

  log(`[TEST] MomentumGate starting for mint=${mint}`, "MOMENTUM");

  try {
    const res = await checkMomentum(mint);
    const { pass, soft, reasons = [], metrics = {}, wsBoost } = res;

    console.log("\n───────────── MOMENTUM RESULT ─────────────");
    console.log(`Mint:         ${mint}`);
    console.log(`Pass:         ${pass ? "✅ YES" : "❌ NO"}`);
    console.log(`Soft pass:    ${soft ? "⚠️ YES" : "NO"}`);
    console.log(`WS Boost:     ${wsBoost ? "🟢 active" : "🔴 none"}`);
    console.log(`Reasons:      ${reasons.length ? reasons.join(", ") : "(none)"}`);
    console.log("───────────── METRICS ─────────────");
    console.log(`Txns5m:       ${safeNum(metrics.txm5)}`);
    console.log(`Buys:         ${safeNum(metrics.buys)}`);
    console.log(`Sells:        ${safeNum(metrics.sells)}`);
    console.log(`Buy ratio:    ${safeNum(metrics.buyRat).toFixed(2)}`);
    console.log(`Vol 5m USD:   ${safeNum(metrics.vol5mUsd).toFixed(2)}`);
    console.log(`Price Δ5m %:  ${safeNum(metrics.price5mPct).toFixed(2)}`);
    console.log(`Age (min):    ${safeNum(metrics.ageMin).toFixed(1)}`);
    console.log(`Liq USD:      ${safeNum(metrics.liqUsd).toFixed(2)}`);
    console.log("───────────────────────────────────\n");
  } catch (e) {
    console.error("❌ Error checking momentum:", e.message || e);
  }
}

await main();
