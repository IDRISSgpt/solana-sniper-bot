// scripts/smoke-sell.mjs
import { autoSellToken } from '../bot/utils/autoSellREST.mjs';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

console.log('Selling 100% of test position…');
const res = await autoSellToken(USDC, 1.0);
console.log('SELL result:', res);
