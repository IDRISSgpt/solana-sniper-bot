// scripts/probeJupSell.mjs
// Sell any SPL token -> WSOL or -> USDC via Jupiter v6.
// Usage examples:
//   node scripts/probeJupSell.mjs <TOKEN_MINT> <DECIMALS> <AMOUNT_TOKENS> WSOL
//   node scripts/probeJupSell.mjs <TOKEN_MINT> <DECIMALS> <AMOUNT_TOKENS> USDC

import dotenv from 'dotenv';
dotenv.config({ override: true });
import { quoteV6, swapV6 } from '../bot/utils/jupiterV6.mjs';

import { quoteV6, swapV6 } from '../bot/utils/jupiterV6.mjs';

const MINTS = {
  WSOL: 'So11111111111111111111111111111111111111112',
  USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
};

const [inMint, decStr, amtTokensStr, outSymRaw='WSOL'] = process.argv.slice(2);
const decimals = Number(decStr);
const amountTokens = Number(amtTokensStr);
const outSym = (outSymRaw || 'WSOL').toUpperCase();

if (!inMint || !Number.isFinite(decimals) || !Number.isFinite(amountTokens) || !(outSym in MINTS)) {
  console.error('Usage: node scripts/probeJupSell.mjs <TOKEN_MINT> <DECIMALS> <AMOUNT_TOKENS> WSOL|USDC');
  process.exit(1);
}

const amountInRaw = BigInt(Math.round(amountTokens * Math.pow(10, decimals)));
console.log(`[probeJupSell] 🔎 Quoting ${amountTokens} tokens (${inMint}) -> ${outSym} …`);

try {
  const quote = await quoteV6({
    inputMint: inMint,
    outputMint: MINTS[outSym],
    amountLamports: amountInRaw.toString(),
    slippageBps: Number(process.env.PROBE_SLIPPAGE_BPS || 2000),
    maxAccounts: Number(process.env.PROBE_MAX_ACCOUNTS || 24),
  });

  const labels = (quote.routePlan || []).map(p => p?.swapInfo?.label).filter(Boolean).join(' -> ') || '(n/a)';
  console.log(`[probeJupSell] ✅ Route via ${labels}. Building swap…`);

  const sig = await swapV6(quote, { wrapAndUnwrapSol: true });
  console.log(`[probeJupSell] ✅ Sent! https://solscan.io/tx/${sig}`);
} catch (e) {
  console.log(`[probeJupSell] ✖ ${e?.message || e}`);
  process.exit(2);
}
