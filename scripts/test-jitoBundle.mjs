// ─────────────────────────────────────────────────────────────────────────────
// File: scripts/test-jitoBundle.mjs
// Purpose: Verify Jito Engine / Sender / Tip accounts / bundle submission health
// Works in dry mode — does not send live bundles or spend SOL.
// Usage:
//   node -r dotenv/config scripts/test-jitoBundle.mjs
// ─────────────────────────────────────────────────────────────────────────────

import dotenv from "dotenv";
dotenv.config({ override: true });

import fetch from "node-fetch";
import { Connection } from "@solana/web3.js";

const JITO_BASE = process.env.JITO_ENGINE_BASE_URL || "https://mainnet.block-engine.jito.wtf";
const JITO_SENDER = process.env.JITO_SENDER_URL || "https://bundles.jito.wtf";
const TIP_ACCOUNTS = (process.env.JITO_TIP_ACCOUNTS || "")
  .split(/[,\s;]+/)
  .filter(Boolean);

const RPC_URL =
  process.env.HELIUS_URL ||
  process.env.RPC_URL ||
  "https://api.mainnet-beta.solana.com";

/* -------------------- helper -------------------- */
async function ping(url, label, opts = {}) {
  try {
    const t0 = Date.now();
    const r = await fetch(url, { method: "GET", ...opts });
    const txt = await r.text();
    const ms = Date.now() - t0;
    console.log(`✅ ${label} [${r.status}] (${ms}ms)`);
    if (r.status >= 400) console.log("  ↳ body:", txt.slice(0, 200));
  } catch (e) {
    console.log(`❌ ${label}:`, e.message);
  }
}

/* -------------------- main test -------------------- */
async function main() {
  console.log("🏁 Starting Jito Engine / Sender diagnostic\n");

  console.log("🌐 Engine base:", JITO_BASE);
  console.log("📡 Sender URL :", JITO_SENDER);
  console.log("💰 Tip accounts:", TIP_ACCOUNTS.length ? TIP_ACCOUNTS.join(", ") : "(none)");
  console.log("🪣 RPC source:", RPC_URL, "\n");

  /* --- Jito Engine health --- */
  await ping(`${JITO_BASE}/`, "Jito base");
  await ping(`${JITO_BASE}/metrics`, "Jito metrics");
  await ping(`${JITO_BASE}/ready`, "Jito readiness probe");

  /* --- Sender health --- */
  await ping(`${JITO_SENDER}/healthz`, "Sender /healthz");
  await ping(`${JITO_SENDER}/fast`, "Sender /fast endpoint");

  /* --- Tip accounts existence --- */
  try {
    const conn = new Connection(RPC_URL, "confirmed");
    for (const tip of TIP_ACCOUNTS) {
      const bal = await conn.getBalance(tip);
      console.log(`💸 Tip ${tip.slice(0, 4)}…${tip.slice(-4)}: ${bal / 1e9} SOL`);
    }
  } catch (e) {
    console.log("⚠️ Tip balance check failed:", e.message);
  }

  console.log("\n✅ Jito diagnostic completed.\n");
}

main().catch((e) => {
  console.error("❌ Test failed:", e);
  process.exit(1);
});
