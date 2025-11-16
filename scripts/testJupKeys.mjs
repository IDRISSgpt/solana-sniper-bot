// scripts/testJupKeys.mjs
import dotenv from "dotenv";
dotenv.config();

import fetch from "node-fetch";
import { JUP_KEYS } from "../bot/utils/env.mjs";

const TEST_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; // USDC
const WSOL_MINT = "So11111111111111111111111111111111111111112";
const AMOUNT = 1000000; // 0.001 SOL

const JUP_URL = `https://api.jup.ag/swap/v1/quote?inputMint=${WSOL_MINT}&outputMint=${TEST_MINT}&amount=${AMOUNT}&swapMode=ExactIn`;

console.log("🔍 Testing all Jupiter API keys...\n");

for (let i = 0; i < JUP_KEYS.length; i++) {
  const key = JUP_KEYS[i];
  const keyPrefix = key.slice(0, 6);

  const headers = {
    "x-api-key": key,
    "Content-Type": "application/json",
    Accept: "*/*",
  };

  try {
    const res = await fetch(JUP_URL, { headers });
    const body = await res.text(); // read as text first

    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch (e) {
      console.error(`❌ Key ${keyPrefix} → Invalid JSON response:\n`, body);
      continue;
    }

    const out = parsed?.outAmount;
    const ok = res.ok ? "✅" : "❌";

    console.log(`${ok} Key ${keyPrefix} → Status: ${res.status} | outAmount: ${out ?? "null"}`);
  } catch (err) {
    console.error(`❌ Key ${keyPrefix} → Fetch error:\n`, err.message);
  }
}

console.log("\n✅ Test complete.");
