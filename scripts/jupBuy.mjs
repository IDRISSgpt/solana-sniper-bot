// File: scripts/jupBuy.mjs
// Buy a token using the venue router (Meteora via Jupiter, Raydium raw, or Jupiter).
// Usage:
//   node scripts/jupBuy.mjs <MINT|USDC|BONK> <SOL_to_spend> [--slip=2000] [--venues=Meteora,Raydium,Jupiter]
// Example:
//   node scripts/jupBuy.mjs BONK 0.05 --slip=2500 --venues=Raydium,Jupiter

import dotenv from 'dotenv';
dotenv.config();

import { tryBuyWithBestVenue } from '../bot/utils/venueRouter.mjs';
import { getKeypair } from '../bot/utils/wallet.mjs'; // ensures wallet loads

const KNOWN = {
  USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  BONK: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xmsbvy8St7pCB3h',
};

function usage() {
  console.log('Usage: node scripts/jupBuy.mjs <MINT|ALIAS> <SOL_to_spend> [--slip=2000] [--venues=Meteora,Raydium,Jupiter]');
  process.exit(1);
}

const [,, mintArg, solArg, ...rest] = process.argv;
if (!mintArg || !solArg) usage();

const MINT = KNOWN[mintArg?.toUpperCase?.()] || mintArg;
const spendSol = Number(solArg);
if (!spendSol || spendSol <= 0) {
  console.error('Invalid SOL amount to spend.');
  process.exit(1);
}

let slippageBps = 2000; // default 20%
let venuesOverride = null;
for (const flag of rest) {
  if (flag.startsWith('--slip=')) slippageBps = Number(flag.split('=')[1] || '2000');
  if (flag.startsWith('--venues=')) venuesOverride = flag.split('=')[1];
}
if (venuesOverride) process.env.VENUE_ORDER = venuesOverride;

// Touch wallet to fail fast if misconfigured
getKeypair();

(async () => {
  console.log(`[BUY] mint=${MINT} spend=${spendSol} SOL slip=${slippageBps} venues=${process.env.VENUE_ORDER || 'default'}`);
  const res = await tryBuyWithBestVenue(MINT, spendSol, { slippageBps, intent: 'manual-buy' });
  if (!res.ok) {
    console.error('[BUY] ❌ Failed across venues:', res.reason || res.error || 'UNKNOWN');
    process.exit(2);
  }
  console.log(`[BUY] ✅ venue=${res.venue} txid=${res.txid || '?'} out=${res.outAmount || '?'} (raw units)`);
  process.exit(0);
})().catch(e => {
  console.error('[BUY] ❌', e?.message || e);
  process.exit(1);
});
