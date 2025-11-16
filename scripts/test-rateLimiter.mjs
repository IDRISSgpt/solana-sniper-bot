// ─────────────────────────────────────────────────────────────────────────────
// File: scripts/test-rateLimiter.mjs
// Purpose: Verify that rateLimiters.mjs + adaptive backoff + key rotation work
// safely against live endpoints (Helius, Syndica, JUP Pro & Ultra).
// Usage:
//   node -r dotenv/config scripts/test-rateLimiter.mjs
// ─────────────────────────────────────────────────────────────────────────────
import dotenv from "dotenv";
import fetch from "node-fetch";
import {
  jupNextApiKey,
  jupRotateKey,
  jupQuotaStatus,
  withHeliusQuota,
  withJupQuota,
  heliusQuotaStatus,
  telemetrySnapshot,
} from "../bot/utils/rateLimiters.mjs";

dotenv.config();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ----------------------- helper pretty printer ----------------------- */
function pretty(obj) {
  return JSON.stringify(obj, null, 2);
}
function logBanner(msg) {
  console.log(`\n🔹 ${msg}\n──────────────────────────────`);
}

/* --------------------------- JUP test --------------------------- */
async function testJupiterLanes() {
  logBanner("Testing Jupiter (Pro / Ultra) Lanes");
  const basePro = process.env.JUP_PRO_BASE_URL || "https://api.jup.ag";
  const baseUltra = process.env.JUP_ULTRA_BASE_URL || "https://api.jup.ag/ultra";
  // Robust parser for JUP_API_KEYS: accept either JSON array or comma/space-separated list
let keys = [];
if (process.env.JUP_API_KEYS) {
  const raw = process.env.JUP_API_KEYS.trim();
  try {
    // try JSON first (["key1","key2"])
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) keys = parsed.map(String).map(s => s.trim()).filter(Boolean);
    else if (typeof parsed === 'string') keys = parsed.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);
  } catch (err) {
    // fallback: split on commas/spaces (key1,key2 or key1 key2)
    keys = raw.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);
  }
}
  console.log(`🗝 Found ${keys.length} JUP key(s)`);

  // Pro lane test
  const proQuoteUrl = `${basePro}/price/v3?ids=SOL&vsToken=USDC`;
  const proRes = await withJupQuota(async () => await fetch(proQuoteUrl, { method: "GET" }));
  console.log(`Pro lane status: ${proRes.status}`);
  const proData = await proRes.json().catch(() => ({}));
  console.log("Sample Pro price:", proData?.data?.[0] || "n/a");

  // Rotate key and test Ultra
  jupRotateKey();
  await sleep(500);
  const ultraQuoteUrl = `${baseUltra}/price/v3?ids=SOL&vsToken=USDC`;
  const ultraRes = await withJupQuota(async () => await fetch(ultraQuoteUrl, { method: "GET" }));
  console.log(`Ultra lane status: ${ultraRes.status}`);
  const ultraData = await ultraRes.json().catch(() => ({}));
  console.log("Sample Ultra price:", ultraData?.data?.[0] || "n/a");

  console.log("Current JUP quota status:", pretty(jupQuotaStatus()));
}

/* --------------------------- HELIUS test --------------------------- */
async function testHeliusLanes() {
  logBanner("Testing Helius RPC Lane");
  const heliusUrl =
    process.env.HELIUS_URL ||
    `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`;
  const payload = {
    jsonrpc: "2.0",
    id: 1,
    method: "getHealth",
    params: [],
  };
  const res = await withHeliusQuota(async () =>
    fetch(heliusUrl, { method: "POST", body: JSON.stringify(payload), headers: { "Content-Type": "application/json" } })
  );
  console.log(`Helius RPC status: ${res.status}`);
  const data = await res.json().catch(() => ({}));
  console.log("Helius health:", data);

  console.log("Current Helius quota status:", pretty(heliusQuotaStatus()));
}

/* --------------------------- Syndica test --------------------------- */
async function testSyndicaLane() {
  logBanner("Testing Syndica RPC Lane");
  const syndicaUrl =
    process.env.SYNDICA_URL ||
    `https://solana-mainnet.api.syndica.io/api-key/${process.env.SYNDICA_API_KEY}`;
  const payload = {
    jsonrpc: "2.0",
    id: 1,
    method: "getEpochInfo",
    params: [],
  };
  const res = await fetch(syndicaUrl, {
    method: "POST",
    body: JSON.stringify(payload),
    headers: { "Content-Type": "application/json" },
  });
  console.log(`Syndica RPC status: ${res.status}`);
  const data = await res.json().catch(() => ({}));
  console.log("Epoch info (slot):", data?.result?.absoluteSlot);
}

/* --------------------------- Summary --------------------------- */
async function main() {
  console.log("🚀 Starting Rate Limiter Integration Test (Safe Mode)");
  console.log("Environment:", process.env.NODE_ENV || "(unset)");

  await testHeliusLanes();
  await sleep(1500);
  await testSyndicaLane();
  await sleep(1500);
  await testJupiterLanes();

  await telemetrySnapshot();
  console.log("\n📊 Telemetry snapshot written to data/doctor.log");
  console.log("✅ Test completed — check doctor.log for lane metrics.\n");
}

main().catch((e) => {
  console.error("❌ Test failed:", e);
  process.exit(1);
});
