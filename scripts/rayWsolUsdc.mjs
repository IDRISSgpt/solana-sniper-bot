// File: scripts/rayWsolUsdc.mjs
// Quick WSOL -> USDC Raydium test with dual-RPC pool scanning.

import dotenv from 'dotenv';
dotenv.config();

import { PublicKey } from '@solana/web3.js';
import { tryRaydiumRawSwap, MINTS } from '../bot/utils/raydiumSwapRaw.mjs';
import { log } from '../bot/utils/logger.mjs';

const WSOL = MINTS.WSOL;
const USDC = MINTS.USDC;

async function main() {
  const solStr = process.argv[2] || '0.02';
  const sol = Number(solStr);
  if (!Number.isFinite(sol) || sol <= 0) {
    console.error('Usage: node scripts/rayWsolUsdc.mjs <SOL-amount>');
    process.exit(1);
  }

  const amountInRaw = Math.round(sol * 1e9);

  log(`[rayTest] Using main RPC: ${process.env.RPC_URL}`);
  if (process.env.RAYDIUM_SCAN_RPC_URL) {
    log(`[rayTest] Using scan RPC: ${process.env.RAYDIUM_SCAN_RPC_URL}`);
  } else {
    log('[rayTest] No RAYDIUM_SCAN_RPC_URL set (will reuse main RPC for discovery).');
  }

  log(`[rayTest] 🧪 Attempting WSOL->USDC via RaydiumRaw…`);
  const res = await tryRaydiumRawSwap(WSOL, USDC, amountInRaw, {
    decimalsIn: 9,  // WSOL
    decimalsOut: 6, // USDC
    symbolIn: 'WSOL',
    symbolOut: 'USDC',
  });

  log(`[rayTest] Swap result: ${JSON.stringify(res)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
