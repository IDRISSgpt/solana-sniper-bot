// File: scripts/probeRaydiumBuy.mjs
// Probe a WSOL -> TOKEN buy via raw Raydium fallback.
// Usage: node scripts/probeRaydiumBuy.mjs USDC 0.02

import dotenv from 'dotenv';
dotenv.config({ override: true });

import { tryRaydiumRawSwap } from '../bot/utils/raydiumSwapRaw.mjs';

const WSOL = 'So11111111111111111111111111111111111111112';
const KNOWN = {
  USDC: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
  USDT: { mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
  BONK: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xhuKH9gZ5iH7z3u', decimals: 5 },
};

// Ensure discovery is wide for this probe
process.env.RAYDIUM_ALLOW_GLOBAL_SCAN = process.env.RAYDIUM_ALLOW_GLOBAL_SCAN || 'true';
process.env.RAYDIUM_ALLOW_ALL = process.env.RAYDIUM_ALLOW_ALL || 'true';
process.env.RAYDIUM_AMM_PROGRAM_IDS = process.env.RAYDIUM_AMM_PROGRAM_IDS ||
  'RVKd61ztZW9Biv6j4zZz4dKKdTqvJdtpXwo1j3gt9M8,675kPX9MHTjS2zt1qfr1NVHuzeLXFQM9H24wFSUt1Mp8';

const [, , tokenArg = 'USDC', solAmountArg = '0.02'] = process.argv;
const meta = KNOWN[tokenArg.toUpperCase()] || { mint: tokenArg.trim(), decimals: 9 };
const outMint = meta.mint;
const outDecimals = meta.decimals;

const inSol = Math.max(Number(solAmountArg) || 0, 0.02);
const amountInRaw = Math.round(inSol * 1_000_000_000); // WSOL lamports

const link = (txid) => `https://solscan.io/tx/${txid}`;

(async () => {
  try {
    console.log(`[probeRaydiumBuy] ▶ Raydium raw swap WSOL -> ${outMint} for ${inSol} SOL ...`);
    console.log(`[probeRaydiumBuy] (ALLOW_ALL=${process.env.RAYDIUM_ALLOW_ALL}, GLOBAL_SCAN=${process.env.RAYDIUM_ALLOW_GLOBAL_SCAN})`);

    // Signature: (mintInStr, mintOutStr, amountInRaw, opts)
    const res = await tryRaydiumRawSwap(WSOL, outMint, amountInRaw, {
      decimalsIn: 9,
      decimalsOut: outDecimals,
      recordBuy: false,
    });

    const { txid, buyAmount, reason, error } = res || {};
    if (!txid) {
      console.error('[probeRaydiumBuy] ❌ No txid returned.');
      if (reason) console.error('[probeRaydiumBuy] Reason:', reason);
      if (error)  console.error('[probeRaydiumBuy] Error:', error?.message || error);
      process.exit(1);
    }

    console.log(`[probeRaydiumBuy] ✅ Swap sent: ${txid}`);
    if (buyAmount != null) console.log(`[probeRaydiumBuy] ~Spent SOL: ${buyAmount}`);
    console.log('Explorer:', link(txid));
    process.exit(0);
  } catch (e) {
    console.error('[probeRaydiumBuy] 💥 Error:', e?.message || e);
    process.exit(1);
  }
})();
