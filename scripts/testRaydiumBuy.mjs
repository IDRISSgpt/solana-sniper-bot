// File: scripts/testRaydiumBuy.mjs

import { tryRaydiumRawSwap } from '../bot/utils/raydiumSwapRaw.mjs';
import dotenv from 'dotenv';
dotenv.config();

const args = process.argv.slice(2);
const mint = args[0] || 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'; // Default: BONK

console.log('[testRaydium] 🚀 Attempting Raydium swap for', mint);

tryRaydiumRawSwap(mint).then((result) => {
  console.log('[testRaydium] 🧾 Result:', result);
}).catch((err) => {
  console.error('[testRaydium] ❌ Unexpected error:', err);
});
