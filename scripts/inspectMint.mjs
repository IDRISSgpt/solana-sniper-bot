// scripts/inspectMint.mjs
import dotenv from 'dotenv';
dotenv.config();
import { PublicKey } from '@solana/web3.js';
import { getPrimaryConnection } from '../bot/utils/rpcRouter.mjs';

const connection = getPrimaryConnection('confirmed');

async function main() {
  const [mintArg, walletArg] = process.argv.slice(2);
  if (!mintArg || !walletArg) {
    console.error('Usage: node scripts/inspectMint.mjs <MINT> <WALLET_PUBKEY>');
    process.exit(1);
  }
  const mint = new PublicKey(mintArg);
  const owner = new PublicKey(walletArg);

  const info = await connection.getParsedAccountInfo(mint);
  console.log('mint account:', !!info?.value);

  try {
    const parsedMint = info.value?.data?.parsed?.info;
    console.log('mint parsed:', parsedMint);
  } catch {}

  const res = await connection.getParsedTokenAccountsByOwner(owner, { mint });
  console.log('token accounts for owner:', res.value.length);
  for (const { pubkey, account } of res.value) {
    const info = account?.data?.parsed?.info;
    console.log(pubkey.toBase58(), 'amount=', info?.tokenAmount?.amount, 'ui=', info?.tokenAmount?.uiAmount, 'decimals=', info?.tokenAmount?.decimals);
  }
}
main().catch(e=>{ console.error(e); process.exit(2); });
