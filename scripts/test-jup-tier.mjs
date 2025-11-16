// File: scripts/test-jup-tier.mjs
// Purpose: Quickly verify current Jupiter tier, active key, and API connectivity.
// Usage:
//   node -r dotenv/config scripts/test-jup-tier.mjs
//   (optional args: --mint <MINT> --amountSol 0.001)

import dotenv from "dotenv";
dotenv.config();

import { jFetch, jupTier, getActiveJupKey, jupHeadersForTelemetry, buildQuoteUrl } from "../bot/utils/jupBase.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).map((a, i, arr) =>
    a.startsWith("--") ? [a.slice(2), arr[i + 1]?.startsWith("--") ? true : arr[i + 1]] : null
  ).filter(Boolean)
);

const mint = args.mint || "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; // default USDC
const amountSol = Number(args.amountSol ?? 0.001);
const lamports = Math.max(1, Math.round(amountSol * 1e9));

const WSOL = "So11111111111111111111111111111111111111112";

console.log("🔍 Jupiter Environment Check");
console.log("──────────────────────────────");
console.log(`JUP_BASE_URL:       ${process.env.JUP_BASE_URL}`);
console.log(`ULTRA_BASE_URL:     ${process.env.ULTRA_BASE_URL}`);
console.log(`JUP_TIER (env):     ${process.env.JUP_TIER}`);
console.log(`Detected tier:      ${jupTier()}`);
console.log(`Active key prefix:  ${(getActiveJupKey() || "").slice(0, 6)}`);
console.log(`All telemetry:`, jupHeadersForTelemetry());
console.log("──────────────────────────────");

const quoteUrl = buildQuoteUrl({
  inputMint: WSOL,
  outputMint: mint,
  amount: lamports,
  slippageBps: 2000,
  onlyDirectRoutes: false,
  restrictIntermediateTokens: false,
});

console.log(`Testing quote → ${quoteUrl}`);
console.log("──────────────────────────────");

(async () => {
  try {
    const res = await jFetch(quoteUrl, { method: "GET" });
    const text = await res.text();
    if (!res.ok) {
      console.log(`❌ HTTP ${res.status}: ${res.statusText}`);
      console.log(`Body: ${text.slice(0, 300)}`);
      process.exit(1);
    }
    try {
      const data = JSON.parse(text);
      const out = data?.outAmount
        ? `${data.outAmount} (${Number(data.outAmount) / 1e6} USDC est)`
        : data?.errorCode || data?.error || "NO_OUTPUT";
      console.log(`✅ Quote OK | outAmount=${out}`);
    } catch {
      console.log(`⚠️ Non-JSON response: ${text.slice(0, 200)}`);
    }
  } catch (err) {
    console.error("❌ Fetch failed:", err.message || err);
  }
})();
