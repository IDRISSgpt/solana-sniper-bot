// File: scripts/manualSell.mjs
// Purpose: Minimal sell tester for DRY_RUN with current autoSellREST.mjs

import dotenv from 'dotenv';
dotenv.config();

import { autoSellToken } from '../bot/utils/autoSellREST.mjs';
import { getTokenInfo } from '../bot/utils/tokenInfo.mjs';
import { getTokenBalanceLamports } from '../bot/utils/holdings.mjs';
import { log } from '../bot/utils/logger.mjs';

const DRY_RUN = process.env.DRY_RUN === '1';
const [,, mintArg] = process.argv;

if (!mintArg) {
  console.error('Usage: node scripts/manualSell.mjs <TOKEN_MINT>');
  process.exit(1);
}

(async () => {
  try {
    log(`[manualSell] 🔻 Starting test sell for ${mintArg}`);

    const balanceLamports = await getTokenBalanceLamports(mintArg);
    if (!balanceLamports || balanceLamports === 0n) {
      throw new Error(`[manualSell] Skipping — no balance or too low (${balanceLamports})`);
    }

    const result = await autoSellToken(mintArg);

    if (DRY_RUN) {
      log(`[manualSell] ✅ DRY_RUN result:`, result);
    } else {
      if (!result?.txid) throw new Error(`[manualSell] Missing txid in result`);
      log(`[manualSell] ✅ Live sell result:`, result);
    }

    log(`[manualSell] ✅ Test sell finished`);
  } catch (err) {
    log(`[manualSell] ❌ Error during test sell: ${err.message || err}`);
  }
})();
