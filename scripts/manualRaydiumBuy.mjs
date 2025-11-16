// scripts/manualRaydiumBuy.mjs
import { tryRaydiumRawSwap } from '../bot/utils/raydiumSwapRaw.mjs';
import { log } from '../bot/utils/logger.mjs';

const tokenMint = 'DezXyWqccDfT4ovqiYvJRXsKxkKxvk73syJJ98x9NraB'; // BONK
const amountIn = 0.01;

(async () => {
  log('TEST', `Triggering raw Raydium buy test for ${tokenMint} with ${amountIn} SOL`);
  const res = await tryRaydiumRawSwap({ tokenMint, amountIn });
  log('TEST', `Result: ${JSON.stringify(res)}`);
})();

