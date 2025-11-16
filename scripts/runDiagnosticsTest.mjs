
//File: scripts/runDiagnosticsTest.mjs

/**
 * runDiagnosticsTest.mjs
 * Usage: node runDiagnosticsTest.mjs <MINT>
 * Runs all diagnostic stages for the provided token mint.
 */

const [,, mint] = process.argv;

if (!mint) {
  console.error("❌ Usage: node runDiagnosticsTest.mjs <MINT>");
  process.exit(1);
}

console.log("🔍 Running diagnostics for mint:", mint);

const { default: path } = await import("path");
const { spawn } = await import("child_process");
const { fileURLToPath } = await import("url");

function run(cmd, args = []) {
  return new Promise((resolve) => {
    console.log("\n▶️ Running:", cmd, args.join(" "));
    const proc = spawn(cmd, args, { stdio: "inherit" });
    proc.on("close", (code) => {
      console.log(`
✅ Done: ${cmd} (exit ${code})`);
      resolve();
    });
  });
}

const root = path.resolve(fileURLToPath(import.meta.url), "../../");

await run("node", [path.join(root, "bot/diagnostics/buyPathAudit.mjs")]);
await run("node", [path.join(root, "bot/diagnostics/lpTriangulation.mjs"), mint]);
await run("node", [path.join(root, "bot/diagnostics/routeObserver.mjs"), mint]);

await run("node", ["-e", `
import('./bot/diagnostics/decisionTrace.mjs').then(
  ({ traceBuyDecision }) =>
    traceBuyDecision({
      mint: "${mint}",
      reason: "TEST_MANUAL_REASON",
      details: { message: "Manual test entry from diagnostics runner" }
    })
);
`]);

console.log("\n🎉 Diagnostics test complete. Check data/doctor and data/diagnostics folders for output.");
