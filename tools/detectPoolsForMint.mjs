// tools/detectPoolsForMint.mjs
import { PublicKey, Connection } from '@solana/web3.js';
import dotenv from 'dotenv';
dotenv.config();

const RPC = process.env.RPC_URLS?.split(',')[0] || 'https://mainnet.helius-rpc.com/?api-key=' + (process.env.HELIUS_API_KEY || '');
const conn = new Connection(RPC, 'confirmed');

async function usage() {
  console.log('Usage: node tools/detectPoolsForMint.mjs <MINT>');
  process.exit(1);
}

if (process.argv.length < 3) usage();

const mint = process.argv[2];

async function main() {
  console.log(`Inspecting mint: ${mint}\nUsing RPC: ${RPC}\n`);
  const mintPk = new PublicKey(mint);

  // 1) largest token accounts
  const largest = await conn.getTokenLargestAccounts(mintPk);
  if (!largest || !largest.value || largest.value.length === 0) {
    console.log('No largest token accounts found.');
    return;
  }

  console.log(`Found ${largest.value.length} largest token accounts (showing all):\n`);
  for (const { address, amount } of largest.value) {
    const ta = address;
    const acc = await conn.getAccountInfo(new PublicKey(ta));
    let owner = '(unknown)';
    let ownerExecutable = false;
    let ownerLamports = 'n/a';
    if (acc) {
      owner = acc.owner.toBase58();
      ownerExecutable = acc.executable || false;
      ownerLamports = acc.lamports || 'n/a';
    }

    // For additional context, fetch parsed token account info
    try {
      const parsed = await conn.getParsedAccountInfo(new PublicKey(ta));
      const data = parsed?.value?.data;
      const parsedUi = parsed?.value ? true : false;
      console.log(`- tokenAccount: ${ta}`);
      console.log(`    owner: ${owner}`);
      console.log(`    owner.executable: ${ownerExecutable}`);
      console.log(`    owner.lamports: ${ownerLamports}`);
      console.log(`    raw amount (base units): ${amount}`);
      console.log(`    solscan tokenAccount: https://solscan.io/account/${ta}`);
      console.log(`    solscan owner: https://solscan.io/account/${owner}`);
      console.log('');
    } catch (e) {
      console.log(`- tokenAccount: ${ta}`);
      console.log(`    owner: ${owner}`);
      console.log(`    owner.executable: ${ownerExecutable}`);
      console.log(`    owner.lamports: ${ownerLamports}`);
      console.log(`    raw amount (base units): ${amount}`);
      console.log(`    solscan tokenAccount: https://solscan.io/account/${ta}`);
      console.log(`    solscan owner: https://solscan.io/account/${owner}`);
      console.log('');
    }
  }

  console.log('--- Done. Inspect the owner addresses on Solscan. If `owner.executable=true` then that token account is owned by a program (likely an AMM vault).');
  console.log('If owners are ordinary wallets (executable=false) but no routes exist in Jupiter, liquidity may be in private pools or onions not indexed by Jupiter.');
}

main().catch((err) => {
  console.error('ERR', err);
  process.exit(1);
});
