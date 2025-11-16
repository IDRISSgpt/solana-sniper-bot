// scripts/inspectHolderHistory.mjs
import { getPrimaryConnection } from '../bot/utils/rpcRouter.mjs';
import { PublicKey } from '@solana/web3.js';

const [ownerAddr, mint] = process.argv.slice(2);
if (!ownerAddr || !mint) {
  console.error('Usage: node scripts/inspectHolderHistory.mjs <ownerAddr> <mint>');
  process.exit(1);
}

(async () => {
  const conn = getPrimaryConnection('confirmed');
  const owner = new PublicKey(ownerAddr);

  // get recent signatures (paginated if needed)
  const sigs = await conn.getSignaturesForAddress(owner, {limit: 200});
  console.log(`Found ${sigs.length} recent signatures for ${ownerAddr}. Scanning for token transfers of mint ${mint}...`);

  for (const s of sigs) {
    const tx = await conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0 });
    if (!tx) continue;
    const meta = tx.meta;
    const inner = tx.transaction.message.instructions || [];
    // quick heuristic: scan parsed token transfers in meta.logMessages or pre/post token balances
    const pre = (meta?.preTokenBalances || []).find(b => b.mint === mint);
    const post = (meta?.postTokenBalances || []).find(b => b.mint === mint);
    if (pre || post) {
      console.log(`- sig ${s.signature} slot=${s.slot}  err=${meta?.err}`);
      console.log(`  pre=${pre ? pre.uiTokenAmount.uiAmountString : 'n/a'} post=${post ? post.uiTokenAmount.uiAmountString : 'n/a'}`);
      console.log(`  https://solscan.io/tx/${s.signature}`);
    }
  }

  console.log('done.');
})();
