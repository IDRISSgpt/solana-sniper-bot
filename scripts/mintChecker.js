
// File: scripts/mintChecker.js
// Description: Diagnostic script to check LP, Route, and DecisionTrace for a given mint

import { triangulateLp } from "../bot/diagnostics/lpTriangulation.mjs";
import { observeRoute } from "../bot/diagnostics/routeObserver.mjs";
import fs from "fs";
import path from "path";
import process from "process";

// Get mint from CLI
const mint = process.argv[2];
if (!mint) {
  console.error("❌ Usage: node scripts/mintChecker.js <MINT>");
  process.exit(1);
}

const TRACE_PATH = path.resolve("data", "doctor", "decision-trace.json");

function findDecisionTrace(mint) {
  try {
    const raw = fs.readFileSync(TRACE_PATH, "utf8");
    const trace = JSON.parse(raw);
    const filtered = trace.filter(x => x?.mint === mint);
    return filtered.length ? filtered : null;
  } catch {
    return null;
  }
}

function summarizeTrace(events) {
  if (!events?.length) return "No decision trace events found for this mint.";
  return events.map(e => {
    return `→ ${e.reason} | ts=${e.ts || "?"} | details=${JSON.stringify(e.details || {}, null, 0)}`;
  }).join("\n");
}

console.log("🧠 Starting mint diagnostic for:", mint);

try {
  const main = async () => {
    console.log("\n🔍 Checking LP triangulation...");
    const lp = await triangulateLp(mint, { record: false });
    console.log("LP:", JSON.stringify(lp, null, 2));

    console.log("\n🔍 Checking Route readiness...");
    const route = await observeRoute(mint);
    console.log("Route:", JSON.stringify(route, null, 2));

    console.log("\n📜 Searching decision-trace.json...");
    const trace = findDecisionTrace(mint);
    console.log(summarizeTrace(trace));
  };

  main().catch(e => {
    console.error("❌ Error during mint check:", e);
  });
} catch (err) {
  console.error("❌ Unexpected error:", err);
  process.exit(1);
}
