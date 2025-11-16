// scripts/diagnoseMintLiquidity.mjs
import dotenv from 'dotenv';
dotenv.config();

import { PublicKey } from '@solana/web3.js';
import { getPrimaryConnection } from '../bot/utils/rpcRouter.mjs';

if (process.argv.length < 3) {
  console.error('Usage: node scripts/diagnoseMintLiquidity.mjs <MINT_PUBKEY>');
  process.exit(2);
}
const MINT = process.argv[2].trim();

async function inspect() {
  const conn = getPrimaryConnection('confirmed');

  const mintPk = new PublicKey(MINT);
  console.log(`Inspecting mint: ${MINT}\n`);

  // 1) largest token accounts
  try {
    const largest = await conn.getTokenLargestAccounts(mintPk);
    const accounts = largest?.value || [];
    console.log(`Found ${accounts.length} largest token accounts (getTokenLargestAccounts):`);
    for (let i = 0; i < accounts.length; i++) {
      const acc = accounts[i];
      const accPub = new PublicKey(acc.address);
      const amountRaw = acc.amount;

      // parsed info for the token account (gives token account owner)
      const parsed = await conn.getParsedAccountInfo(accPub);
      const parsedData = parsed?.value?.data?.parsed ?? null;
      const tokenAccountOwner = parsedData?.info?.owner ?? '(unknown)';
      const tokenAccountMint = parsedData?.info?.mint ?? '(unknown)';

      // account-info for the token-account owner (to see if owner is a program/executable)
      let ownerInfo = null;
      try {
        ownerInfo = await conn.getAccountInfo(new PublicKey(tokenAccountOwner));
      } catch (e) { /* ignore */ }

      const ownerIsProgram = !!ownerInfo?.executable;
      const ownerLamports = ownerInfo ? ownerInfo.lamports : null;

      console.log(`- tokenAccount: ${accPub.toBase58()}`);
      console.log(`    tokenAccountOwner (wallet): ${tokenAccountOwner} ${ownerIsProgram ? '(program/executable)' : ''}`);
      console.log(`    ownerLamports: ${ownerLamports ?? 'n/a'}    rawAmount: ${amountRaw}`);
      console.log(`    parsed.tokenAccountMint: ${tokenAccountMint}`);
    }
  } catch (e) {
    console.error('getTokenLargestAccounts failed:', e?.message || e);
  }

  // 2) parsed token accounts by mint (full list, up to RPC limit)
  try {
    const parsedList = await conn.getParsedTokenAccountsByOwner(
      // to find *all* holders we'd normally query getProgramAccounts for token program;
      // here we pull all token accounts by scanning the mint's associated token accounts via largest first.
      // Instead, fetch via getProgramAccounts with memcmp would be heavier; show parsed for the largest ones above.
      // We still report total supply + parsed mint info:
      new PublicKey(mintPk),
      { programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') }
    );
    console.log('\nNote: getParsedTokenAccountsByOwner with the mint as "owner" is unsuitable; use the largest token accounts above for immediate diagnostics.');
  } catch (e) {
    // ignore — this call is informational and may fail depending on RPC
  }

  // 3) mint account info (decimals, supply)
  try {
    const mintInfo = await conn.getParsedAccountInfo(mintPk);
    const parsedMint = mintInfo?.value?.data?.parsed ?? null;
    console.log('\nMint parsed info:');
    console.log(JSON.stringify(parsedMint?.info ?? parsedMint ?? '(none)', null, 2));
  } catch (e) {
    console.error('mint parsed info fetch failed:', e?.message || e);
  }

  console.log('\nDiagnostics done — next recommended actions:');
  console.log('- If many top tokenAccountOwner entries are marked "(program/executable)", liquidity is likely inside program-owned pools (AMMs).');
  console.log('- If owners are ordinary wallets but aggregators still fail, liquidity may be in private pools or off-indexed AMMs.');
  console.log('- Copy top tokenAccount addresses and open them in Solscan to inspect which program/account owns them and whether they are pool vaults.');
}

inspect().catch(e => {
  console.error('Fatal error:', e?.message || e);
  process.exit(1);
});
