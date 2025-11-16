// File: scripts/manualRaydiumTest.mjs

import { tryRaydiumRawSwap } from '../bot/utils/raydiumSwapRaw.mjs';

const testMint = 'Es9vMFrzaCERi2AcxFMGkYZFTAuByfs8fsyCMz8da9rR'; // USDT (replace with BONK or WIF if needed)

tryRaydiumRawSwap(testMint).then((result) => {
  console.log('Swap result:', result);
});
