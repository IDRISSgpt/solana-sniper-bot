// scripts/smoke-quote.mjs
import { quoteV6 } from '../bot/utils/jupiterV6.mjs';

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'; // high-liquidity

const lamports = Math.round(0.005 * 1e9);
const q = await quoteV6({ inputMint: WSOL, outputMint: USDC, amountLamports: lamports });
console.log('OK quote:', { in: lamports, out: q.outAmount, priceImpactPct: q.priceImpactPct });
