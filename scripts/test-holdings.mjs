// ───────────────────────────────
// File: scripts/test-holdings.mjs
// Purpose: Quick check to see if the bot has active holdings or if autosell is looping on empty.
// ───────────────────────────────
import dotenv from "dotenv";
dotenv.config();

import { getCurrentHoldings } from "../bot/utils/pnlTracker.mjs";

(async () => {
  console.log("[test-holdings] 🔍 Checking live holdings...");
  try {
    const holdings = await getCurrentHoldings();
    if (!holdings || !holdings.length) {
      console.log("⚠️ No active holdings found — autosell may be idling intentionally.");
    } else {
      console.log(`✅ Found ${holdings.length} active holding(s):`);
      holdings.forEach((h, i) => {
        console.log(
          `${i + 1}. ${h.symbol || h.mint} | qty=${h.amount} | buy=${h.buyPrice} | current=${h.currentPrice || "?"}`
        );
      });
    }
  } catch (err) {
    console.error("❌ Error fetching holdings:", err);
  }
})();
