// File: scripts/manualBuy.mjs
// Clean & direct manual buy executor (for testing or triggering live buys)
// Works with bot/utils/autoBuyREST.mjs
// ──────────────────────────────────────────────────────────────────────────────

/* -------------------------- FORCE_REAL override -------------------------- */
// Ensure FORCE_REAL=1|true disables DRY_RUN even before dotenv/env.mjs is loaded.
if (process.env.FORCE_REAL === '1' || String(process.env.FORCE_REAL).toLowerCase() === 'true') {
  process.env.DRY_RUN = 'false';
  process.env.__FORCE_REAL_ENFORCED = '1';
  console.log('[manualBuy] ⚡ FORCE_REAL active → DRY_RUN disabled');
}

import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';
dotenv.config();

const [,, mintArg, amountArg] = process.argv;
if (!mintArg || !amountArg) {
  console.error('Usage: node scripts/manualBuy.mjs <MINT_OR_SYMBOL> <AMOUNT_IN_SOL>');
  process.exit(1);
}

const MINT = String(mintArg).trim();
const AMOUNT_SOL = Number(amountArg);
if (!Number.isFinite(AMOUNT_SOL) || AMOUNT_SOL <= 0) {
  console.error('❌ Invalid SOL amount:', amountArg);
  process.exit(1);
}

console.log(`[manualBuy] ⚡ Starting manual buy for ${MINT} @ ${AMOUNT_SOL} SOL`);
console.log(`[env] ⚡ FORCE_REAL=${process.env.FORCE_REAL} | DRY_RUN=${process.env.DRY_RUN}`);

(async () => {
  try {
    const modPath = path.resolve('./bot/utils/autoBuyREST.mjs');
    if (!fs.existsSync(modPath)) throw new Error(`autoBuyREST.mjs not found at ${modPath}`);
    const { autoBuyToken } = await import(modPath + '?v=' + Date.now());

    if (typeof autoBuyToken !== 'function') {
      throw new Error('autoBuyToken() export not found in autoBuyREST.mjs');
    }

    console.log('[manualBuy] 🚀 Calling autoBuyToken() ...');
    const result = await autoBuyToken(MINT, { amountSol: AMOUNT_SOL });

    console.log('\n[manualBuy] ✅ Result:');
    console.log(JSON.stringify(result, null, 2));

    if (result?.txid) {
      console.log(`\n🔗 https://solscan.io/tx/${result.txid}`);
    }

  } catch (err) {
    console.error('[manualBuy] ❌ Error:', err.message || err);
    if (err.stack) console.error(err.stack.split('\n').slice(0,6).join('\n'));
  }
})();
