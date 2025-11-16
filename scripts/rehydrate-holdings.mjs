// ──────────────────────────────
// File: scripts/rehydrate-holdings.mjs
// Purpose: rebuild data/holdings.json from data/trades.json
// ──────────────────────────────
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TRADES_FILE = path.join(__dirname, "../data/trades.json");
const HOLDINGS_FILE = path.join(__dirname, "../data/holdings.json");

console.log("[rehydrate] 🧩 Rehydrating holdings from trades.json...");

if (!fs.existsSync(TRADES_FILE)) {
  console.error("❌ trades.json not found.");
  process.exit(1);
}

const trades = JSON.parse(fs.readFileSync(TRADES_FILE, "utf8"));
if (!Array.isArray(trades)) {
  console.error("❌ trades.json is not an array.");
  process.exit(1);
}

const holdings = {};
for (const t of trades) {
  if (t.type === "buy") {
    holdings[t.mint] = {
      mint: t.mint,
      amountSol: t.buyAmount ?? 0,
      buyPrice: t.buyPrice ?? null,
      timestamp: t.timestamp ?? Date.now(),
      lastUpdated: new Date().toISOString(),
    };
  } else if (t.type === "sell") {
    // remove sold positions
    delete holdings[t.mint];
  }
}

fs.writeFileSync(HOLDINGS_FILE, JSON.stringify(holdings, null, 2));
console.log(`✅ Rehydrated ${Object.keys(holdings).length} holding(s).`);
console.log(`📝 Saved to ${HOLDINGS_FILE}`);
