// File: bot/daemons/diagnosticsDaemon.mjs
// Runs the diagnostic stages periodically or for a single mint via CLI.
// No dependencies on your trading loop.

import "../utils/fetch-debug.mjs"; // if you have it; safe to keep/ignore
import path from "path";
import fs from "fs";

import { triangulateLp } from "../diagnostics/lpTriangulation.mjs";
import { observeRoute } from "../diagnostics/routeObserver.mjs";
import { auditBuyPath } from "../diagnostics/buyPathAudit.mjs";
import { traceBuyDecision } from "../diagnostics/decisionTrace.mjs";

const INTERVAL_MS = Number(process.env.DIAG_HEARTBEAT_MS ?? 15_000);
const ONE_SHOT_MINT = process.env.DIAG_MINT || process.argv[2] || "";

function log(s){ console.log(`[diagnosticsDaemon] ${s}`); }

async function runOnce(mint = "") {
  log("audit buy-path…");
  const audit = await auditBuyPath().catch(e=>({ ok:false, err:String(e?.message||e) }));
  log(`buy-path ok=${audit.ok}`);

  if (mint) {
    log(`triangulate LP for ${mint}…`);
    const lp = await triangulateLp(mint, { record:true }).catch(()=>null);
    log(`LP ~ ${lp?.lpSol ?? 0} SOL via ${lp?.preferred ?? "none"}`);

    log(`observe route for ${mint}…`);
    const r = await observeRoute(mint).catch(()=>null);
    log(`route: ws=${r?.wsReady} jup=${r?.jupQuoteOk} out=${r?.outAmount}`);
  } else {
    log("No mint provided; run with env DIAG_MINT=<mint> or CLI arg to probe a specific token.");
  }

  // Signal in decision trace
  try { traceBuyDecision({ mint: mint || "<none>", reason:"DIAG_RUN", details: { auditOk: audit.ok } }); } catch {}
}

if (ONE_SHOT_MINT) {
  // one-off mode
  runOnce(ONE_SHOT_MINT).then(()=>process.exit(0)).catch(()=>process.exit(1));
} else {
  // heartbeat mode
  log(`Starting heartbeat every ${INTERVAL_MS}ms (set DIAG_MINT to probe a mint each tick)…`);
  setInterval(()=>runOnce(process.env.DIAG_MINT || ""), INTERVAL_MS);
}
