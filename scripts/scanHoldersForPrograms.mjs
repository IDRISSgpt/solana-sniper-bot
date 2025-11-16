// scripts/scanHoldersForPrograms.mjs
import dotenv from 'dotenv';
dotenv.config();

import { PublicKey } from '@solana/web3.js';
import { getPrimaryConnection } from '../bot/utils/rpcRouter.mjs';

if (process.argv.length < 3) {
  console.error('Usage: node scripts/scanHoldersForPrograms.mjs <MINT>');
  process.exit(1);
}

const mint = new PublicKey(process.argv[2]);
const conn = getPrimaryConnection('confirmed');

async function main() {
  const largest = await conn.getTokenLargestAccounts(mint);
  for (const acct of largest.value.slice(0, 50)) {
    const pk = acct.address;
    const info = await conn.getAccountInfo(pk);
    if (!info) continue;
    const owner = info.owner.toBase58();
    const ownerInfo = await conn.getAccountInfo(info.owner);
    const ownerExec = ownerInfo ? !!ownerInfo.executable : false;
    console.log(`${pk} owner=${owner} owner.executable=${ownerExec} lamports=${info.lamports}`);
  }
}

main().catch(e => { console.error(e); process.exit(2); });
