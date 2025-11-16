// scripts/findTopHolders.mjs
import dotenv from 'dotenv';
dotenv.config();

import { PublicKey } from '@solana/web3.js';
import { getPrimaryConnection } from '../bot/utils/rpcRouter.mjs';

if (process.argv.length < 3) {
  console.error('Usage: node scripts/findTopHolders.mjs <MINT>');
  process.exit(1);
}

const mintStr = process.argv[2];
const mint = new PublicKey(mintStr);
const conn = getPrimaryConnection('confirmed');

async function main() {
  console.log('Inspecting mint:', mint.toBase58());
  const largest = await conn.getTokenLargestAccounts(mint);
  if (!largest || !largest.value || largest.value.length === 0) {
    console.log('No token accounts found.');
    return;
  }

  console.log(`Found ${largest.value.length} largest accounts (max 20 shown):`);
  for (const acct of largest.value.slice(0, 20)) {
    try {
      const pk = acct.address;
      const amtRaw = BigInt(acct.amount || '0');
      const info = await conn.getParsedAccountInfo(pk);
      const owner = info?.value?.data?.parsed?.info?.owner ?? (info?.value?.owner?.toBase58?.() || 'unknown');
      const parsed = info?.value?.data?.parsed?.info;
      const uiAmount = parsed?.tokenAmount?.uiAmount ?? null;
      const decimals = parsed?.tokenAmount?.decimals ?? null;
      console.log(`- ${pk}  owner=${owner}  raw=${amtRaw.toString()}  ui=${uiAmount}  dec=${decimals}`);
    } catch (e) {
      console.log('- (error reading account):', e?.message || e);
    }
  }

  // Also print total supply & mint info
  try {
    const mintInfo = await conn.getParsedAccountInfo(mint);
    console.log('----- mint parsed info -----');
    console.log(JSON.stringify(mintInfo?.value?.data?.parsed?.info ?? mintInfo?.value?.data ?? {}, null, 2));
  } catch (e) {
    console.warn('Failed to fetch mint info:', e?.message || e);
  }
}

main().catch(e => { console.error(e); process.exit(2); });
