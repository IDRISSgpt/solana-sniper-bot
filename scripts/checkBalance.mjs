// scripts/checkBalance.mjs
// Prints what the bot THINKS your balance is and the wallet it's using.

import fs from 'fs';
import path from 'path';

// Try to load .env via dotenv if available; otherwise skip silently
try {
  const dotenv = await import('dotenv').catch(() => null);
  dotenv?.config?.({ override: true });
} catch {}

const root = process.cwd();

// Lazy import wallet helpers
const wallet = await import(path.join(root, 'bot/utils/wallet.mjs')).catch((e) => {
  console.error('[checkBalance] ❌ Cannot load bot/utils/wallet.mjs', e?.message || e);
  process.exit(1);
});

async function main() {
  try {
    const pkStr = wallet.getPublicKeyString ? wallet.getPublicKeyString() : '(unknown)';
    const lamports = await wallet.getWalletBalance();
    const sol = lamports / 1e9;

    console.log('==========================================');
    console.log('Wallet address:', pkStr);
    console.log('Balance (lamports):', lamports);
    console.log('Balance (SOL):', sol);
    console.log('ENV wallet path:', process.env.KEYPAIR_PATH || process.env.WALLET_PATH || '(unset)');
    console.log('==========================================');

    // Optional: sanity check for min buy thresholds
    const minBal = Number(process.env.MIN_BALANCE_SOL || 0);
    const buyAmt = Number(process.env.BUY_AMOUNT_SOL || 0);
    if (minBal || buyAmt) {
      const needed = minBal + buyAmt;
      console.log(`[Sanity] MIN_BALANCE_SOL=${minBal}, BUY_AMOUNT_SOL=${buyAmt}, Needed >= ${needed} SOL`);
      if (sol < needed) {
        console.log('[Sanity] ❗ Current SOL is below configured threshold for buying.');
      } else {
        console.log('[Sanity] ✅ Current SOL is sufficient for at least one buy (per config).');
      }
    }
  } catch (e) {
    console.error('[checkBalance] ❌ Failed to read balance:', e?.message || e);
    process.exit(1);
  }
}

main();
