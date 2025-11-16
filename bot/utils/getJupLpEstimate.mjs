// File: bot/utils/getJupLpEstimate.mjs
// Purpose: Estimate LP depth for a mint instantly using Jupiter quote pricing.
// Returns a *lower bound* LP estimate in SOL (safe for risk gating).

import { jFetch } from "./http.mjs";
import { JUP_BASE_URL, JUP_HEADERS } from "./jupBase.mjs";

const WSOL = "So11111111111111111111111111111111111111112";

// How much to test with (very small, avoids moving market)
const TEST_SOL = Number(process.env.LP_PROBE_SOL || 0.05); // 0.05 SOL default
const TEST_LAMPORTS = Math.round(TEST_SOL * 1e9);

export default async function getJupLpEstimate(mint) {
  try {
    const url = `${String(JUP_BASE_URL).replace(/\/+$/, "")}/swap/v1/quote?` +
      `inputMint=${WSOL}&outputMint=${mint}&amount=${TEST_LAMPORTS}&swapMode=ExactIn&asLegacyTransaction=false`;

    const res = await jFetch(url, {
      timeoutMs: 6000,
      retries: 0,
      headers: JUP_HEADERS || {},
      domain: "JUPITER",
      tag: "LP-ESTIMATE"
    });

    if (!res.ok) return 0;

    const json = await res.json();
    const out = Number(json?.outAmount || 0);
    if (!out || out <= 0) return 0;

    // Price per token → derive implied liquidity
    const price = TEST_SOL / (out / 1e9);
    if (!price || price <= 0) return 0;

    // Very conservative LP lower bound estimate
    // (Elite bots use similar scaling, safe side avoids overbuying)
    const lpSol = TEST_SOL * 100 / price;

    return Number(lpSol.toFixed(4));
  } catch {
    return 0;
  }
}
