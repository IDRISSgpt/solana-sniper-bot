// File: scripts/rebuild-holdings-from-chain.mjs
// Purpose: Rebuild data/holdings.json from on-chain wallet balances
// Notes:
//   - Scans all SPL tokens held by your wallet
//   - Writes fresh holdings.json with balanceRaw + timestamps
//   - Ignores zero balances
//   - Safe to run anytime; overwrites old holdings.json
//   - Use this to rehydrate after DRY_RUN or FORCE_REAL desync

import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { Connection, PublicKey } from "@solana/web3.js";
dotenv.config();

const DATA_DIR = path.resolve("./data");
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const OUT_FILE = path.join(DATA_DIR, "holdings.json");

const WALLET_ADDRESS = process.env.WALLET_ADDRESS || process.env.WALLET_PUBLIC_KEY;
const RPC_URL = process.env.RPC_URL || process.env.RPC_PRIMARY || "https://api.mainnet-beta.solana.com";

if (!WALLET_ADDRESS) {
  console.error("❌ Missing WALLET_ADDRESS in .env");
  process.exit(1);
}

const wallet = new PublicKey(WALLET_ADDRESS);
const conn = new Connection(RPC_URL, "confirmed");

console.log(`[rehydrate] 🔍 Fetching on-chain SPL balances for wallet: ${wallet.toBase58()}`);
console.log(`[rehydrate] RPC: ${RPC_URL}`);

try {
  const tokens = await conn.getParsedTokenAccountsByOwner(
    wallet,
    { programId: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA") },
    "confirmed"
  );

  const out = {};
  let totalCount = 0;
  let nonZero = 0;

  for (const { account } of tokens.value) {
    totalCount++;
    const info = account.data.parsed.info;
    const mint = info.mint;
    const uiAmount = Number(info.tokenAmount.uiAmount || 0);
    const rawAmount = String(info.tokenAmount.amount || "0");

    if (uiAmount <= 0) continue;
    nonZero++;

    out[mint] = {
      mint,
      balanceRaw: rawAmount,
      balanceUi: uiAmount,
      buyPrice: null,
      timestamp: Date.now(),
      lastUpdated: new Date().toISOString(),
    };
  }

  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2));
  console.log(`✅ Wrote ${nonZero}/${totalCount} non-zero tokens to ${OUT_FILE}`);
  console.log("🩵 Example:", Object.keys(out).slice(0, 5).join(", ") || "No tokens found");

} catch (e) {
  console.error("❌ Error rebuilding holdings:", e.message);
  process.exit(1);
}
