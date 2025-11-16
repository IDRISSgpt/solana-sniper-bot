#!/usr/bin/env node
// scripts/testFee.mjs
// Query QuickNode Solana Priority Fee API (qn_estimatePriorityFees v2)

import dotenv from "dotenv";
dotenv.config();

const QUICKNODE_URL =
  (process.env.QUICKNODE_RPC_URL ||
    process.env.RPC_QUICKNODE_URL ||
    "").trim();

if (!QUICKNODE_URL) {
  console.error(
    "❌ No QuickNode RPC URL found in env. Set QUICKNODE_RPC_URL or RPC_QUICKNODE_URL in .env"
  );
  process.exit(1);
}

// Correct payload with api_version:2
const body = {
  jsonrpc: "2.0",
  id: 1,
  method: "qn_estimatePriorityFees",
  params: { last_n_blocks: 100, api_version: 2 },
};

async function main() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);

  try {
    console.log(`→ Querying QuickNode Priority Fee API: ${QUICKNODE_URL}`);
    const res = await fetch(QUICKNODE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      console.error(`❌ HTTP ${res.status} from QuickNode: ${txt.slice(0, 400)}`);
      process.exit(2);
    }

    const j = await res.json().catch((e) => {
      console.error("❌ Failed to parse JSON from QuickNode:", e?.message || e);
      return null;
    });

    if (!j) return process.exit(3);

    console.log("--- Raw response ---");
    console.log(JSON.stringify(j, null, 2));

    const r = j.result || {};
    const p95 = r.percentile_95 ?? r.percentile_90 ?? r.median ?? null;
    const p99 = r.percentile_99 ?? null;
    const median = r.median ?? null;

    console.log("--- Parsed fees (μLamports per compute unit) ---");
    console.log(`percentile_95: ${p95 ?? "N/A"}`);
    console.log(`percentile_99: ${p99 ?? "N/A"}`);
    console.log(`median:        ${median ?? "N/A"}`);

    const useUltra = String(process.env.ULTRA_ENABLED || "false").toLowerCase() === "true";
    const chosen =
      useUltra && Number.isFinite(+p99)
        ? +p99
        : Number.isFinite(+p95)
        ? +p95
        : null;

    console.log(
      `\nSuggested priority fee (ULTRA_ENABLED=${useUltra}): ${
        chosen ?? "fallback to CU_PRICE_MICROLAMPORTS or PRIORITY_FEE_LAMPORTS"
      }`
    );

    process.exit(0);
  } catch (e) {
    if (e?.name === "AbortError") {
      console.error("❌ Request timed out (7s). QuickNode may be slow or unreachable.");
      process.exit(4);
    }
    console.error("❌ Error querying QuickNode:", e?.message || e);
    process.exit(5);
  } finally {
    clearTimeout(timeout);
  }
}

main();
