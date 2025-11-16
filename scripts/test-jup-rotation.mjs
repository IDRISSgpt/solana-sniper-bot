// File: scripts/test-jup-rotation.mjs
// Purpose: Sequentially test all Jupiter API keys and print response codes/results
// Usage: node -r dotenv/config scripts/test-jup-rotation.mjs
// (optional) --mint <MINT> --amountSol 0.001

import dotenv from "dotenv";
dotenv.config();

import fetch from "node-fetch";

const args = Object.fromEntries(
  process.argv.slice(2).map((a, i, arr) =>
    a.startsWith("--") ? [a.slice(2), arr[i + 1]?.startsWith("--") ? true : arr[i + 1]] : null
  ).filter(Boolean)
);

const mint = args.mint || "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; // USDC default
const amountSol = Number(args.amountSol ?? 0.001);
const lamports = Math.max(1, Math.round(amountSol * 1e9));
const WSOL = "So11111111111111111111111111111111111111112";

const BASE = process.env.JUP_BASE_URL || "https://api.jup.ag";
const QUOTE_PATH = process.env.JUP_QUOTE_PATH || "/swap/v1/quote";
const KEYS = (process.env.JUP_API_KEYS || "").split(",").map(k => k.trim()).filter(Boolean);

if (KEYS.length === 0) {
  console.error("❌ No JUP_API_KEYS found in .env");
  process.exit(1);
}

console.log(`🔍 Testing Jupiter keys (${KEYS.length}) against ${BASE}${QUOTE_PATH}`);
console.log("──────────────────────────────────────────────────────────────");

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

async function testKey(key) {
  const prefix = key.slice(0, 6);
  const url = `${BASE}${QUOTE_PATH}?${query}`;
  const start = Date.now();
  try {
    const res = await fetch(url, {
      headers: { "x-api-key": key, Accept: "application/json" },
    });
    const ms = Date.now() - start;
    const txt = await res.text();
    let status = res.status;
    let outcome = "UNKNOWN";
    try {
      const json = JSON.parse(txt);
      outcome = json.errorCode || json.error || (json.outAmount ? "OK" : "NO_OUTPUT");
    } catch {
      outcome = txt.slice(0, 40);
    }

    let icon = "🟢";
    if (status === 401 || status === 403) icon = "🔴";
    else if (status === 429) icon = "🟠";
    else if (outcome.includes("COULD_NOT")) icon = "⚪";

    console.log(`${icon} key=${prefix} | status=${status} | ${outcome} | ${ms}ms`);
  } catch (err) {
    console.log(`❌ key=${prefix} | ${err.message || err}`);
  }
}

(async () => {
  for (const key of KEYS) {
    await testKey(key);
    await new Promise(r => setTimeout(r, 800)); // slight delay between keys
  }
  console.log("──────────────────────────────────────────────────────────────");
  console.log("✅ Rotation test complete.");
})();
