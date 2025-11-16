// File: scripts/manualBuyTest.mjs
// Purpose: Manual Jupiter path test — runs handleMint() with user-provided mint
// Usage:  DRY_RUN=true node -r dotenv/config scripts/manualBuyTest.mjs <MINT> [AMOUNT_SOL]

import { handleMint } from "../bot/trading/handleMint.mjs";

const mintArg = process.argv[2];
if (!mintArg) {
  console.error("Usage: node -r dotenv/config scripts/manualBuyTest.mjs <MINT> [AMOUNT_SOL]");
  process.exit(1);
}

console.log(`[manualBuyTest] 🚀 Triggering handleMint for ${mintArg}`);
handleMint(mintArg);
