// scripts/whichJupKey.mjs
// ───────────────────────────────────────────────────────────────
// Prints current Jupiter API key rotation state and active tier.
// Uses rateLimiters.mjs telemetry snapshot to show real-time info.
//
// Usage:
//   node -r dotenv/config scripts/whichJupKey.mjs
// ───────────────────────────────────────────────────────────────

import { jupCurrentApiKey, jupQuotaStatus, telemetrySnapshot } from "../bot/utils/rateLimiters.mjs";
import dotenv from "dotenv";
dotenv.config();

async function main() {
  console.log("🔎 Checking active Jupiter API key and tier...\n");

  const currentKey = jupCurrentApiKey();
  const quota = jupQuotaStatus();
  const snap = await telemetrySnapshot();

  const proKey = String(process.env.JUP_API_KEY || "").trim();
  const ultraKey = String(process.env.ULTRA_API_KEY || "").trim();

  let tier = "unknown";
  if (currentKey === proKey) tier = "Pro ($200/mo)";
  else if (currentKey === ultraKey) tier = "Ultra (Beta)";
  else tier = "Lite / fallback";

  const masked = currentKey ? `${currentKey.slice(0, 6)}...${currentKey.slice(-4)}` : "none";

  console.log(`🪙 Active Jupiter Key Index: ${quota.jupCurrentKeyIndex}`);
  console.log(`🔑 Current Key: ${masked}`);
  console.log(`🏷️  Tier: ${tier}`);
  console.log(`📊 Quota Snapshot:`);
  console.log(JSON.stringify(quota, null, 2));

  console.log("\n🩵 Telemetry snapshot (short view):");
  console.log(JSON.stringify(snap.quotas?.jup, null, 2));

  console.log("\n✅ Done — if status shows coolingMs: 0 and no strikes, all lanes are good.\n");
}

main().catch((e) => {
  console.error("❌ Error:", e.message || e);
  process.exit(1);
});
