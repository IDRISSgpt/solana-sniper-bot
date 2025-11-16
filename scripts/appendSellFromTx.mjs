// scripts/appendSellFromTx.mjs
import fs from 'node:fs/promises';
import path from 'node:path';
import { Connection, PublicKey } from '@solana/web3.js';
import dotenv from 'dotenv';

dotenv.config({ path: path.join(process.cwd(), '.env') });

const RPC = process.env.RPC_URL || 'https://api.mainnet-beta.solana.com';
const TRADES = path.join(process.cwd(), 'data/trades.json');

const b58re = /^[1-9A-HJ-NP-Za-km-z]{43,88}$/;
const lamportsToSol = (l) => (l ?? 0) / 1_000_000_000;

async function main() {
  const [txid, mintStr, walletStr, fractionStr] = process.argv.slice(2);

  if (!txid || !mintStr || !walletStr) {
    console.error('Usage: node scripts/appendSellFromTx.mjs <txid> <mint> <wallet> [sellFraction]');
    process.exit(1);
  }
  if (!b58re.test(txid)) {
    console.log(`skip: not a real signature -> ${txid}`);
    process.exit(0);
  }

  const sellFraction = fractionStr ? Number(fractionStr) : null;

  const mint = new PublicKey(mintStr);
  const owner = new PublicKey(walletStr);

  const conn = new Connection(RPC, { commitment: 'confirmed' });
  const info = await conn.getTransaction(txid, {
    maxSupportedTransactionVersion: 0,
    commitment: 'confirmed',
  });
  if (!info) throw new Error('Transaction not found or not confirmed yet');

  // ---- fees (lamports & sol)
  const feeLamports = info.meta?.fee ?? null;
  const feeSellSol = lamportsToSol(feeLamports);

  // ---- SOL delta for owner (net)
  const acctKeys = info.transaction.message.getAccountKeys({
    accountKeysFromLookups: info.meta?.loadedAddresses,
  });
  const ownerIdx = acctKeys.staticAccountKeys.findIndex(
    (k) => k.toBase58() === owner.toBase58(),
  );

  let amountSol = null;
  if (ownerIdx >= 0) {
    const pre = info.meta?.preBalances?.[ownerIdx];
    const post = info.meta?.postBalances?.[ownerIdx];
    if (typeof pre === 'number' && typeof post === 'number') {
      amountSol = lamportsToSol(post - pre);
    }
  }

  // ---- token units sold (raw & ui) for owner+mint
  // We diff pre/post token balances for (owner, mint).
  const preTB = info.meta?.preTokenBalances ?? [];
  const postTB = info.meta?.postTokenBalances ?? [];

  // Build maps: key = owner:mint
  const keyOf = (tb) => `${tb.owner || tb.uiTokenAmount?.owner || ''}:${tb.mint}`;
  const preMap = new Map(preTB.map((tb) => [keyOf(tb), tb]));
  const postMap = new Map(postTB.map((tb) => [keyOf(tb), tb]));

  // Select the record for *our* owner+mint (if present)
  const k = `${owner.toBase58()}:${mint.toBase58()}`;
  const preRec = preMap.get(k);
  const postRec = postMap.get(k);

  let unitsRaw = null;
  let unitsUi = null;

  // If both sides exist, compute delta = post - pre (sells will be negative)
  // If only pre side exists and post missing (e.g., ATA closed), treat post as 0.
  // decimals from whichever record exists.
  const decimals =
    preRec?.uiTokenAmount?.decimals ??
    postRec?.uiTokenAmount?.decimals ??
    null;

  const n = (x) => (x == null ? null : Number(x));
  const preAmt = n(preRec?.uiTokenAmount?.amount);
  const postAmt = n(postRec?.uiTokenAmount?.amount);

  if (decimals != null && (preAmt != null || postAmt != null)) {
    const preA = preAmt ?? 0;
    const postA = postAmt ?? 0;
    const deltaRaw = postA - preA; // expect negative on sell
    unitsRaw = deltaRaw;
    unitsUi = decimals >= 0 ? deltaRaw / 10 ** decimals : null;

    // Make them positive "units sold" if you prefer (comment out if you want signed):
    if (unitsRaw < 0) {
      unitsRaw = -unitsRaw;
      unitsUi = unitsUi != null ? -unitsUi : null;
    }
  }

  // ---- prepare row
  const row = {
    mint: mint.toBase58(),
    type: 'sell',
    txid,
    symbol: '',
    timestamp: info.blockTime ? info.blockTime * 1000 : Date.now(),
    time: info.blockTime ? new Date(info.blockTime * 1000).toISOString() : new Date().toISOString(),
    feeBuyLamports: null,
    feeSellLamports: feeLamports,
    feeBuySol: 0,
    feeSellSol,
    venue: 'Ultra',
    sellFraction,
    amountSol,
    feeLamports,
    unitsRaw, // raw token units (in mint base units)
    unitsUi,  // ui units using mint decimals
  };

  // ---- append once (idempotent by mint+type+txid)
  let arr = [];
  try {
    const txt = await fs.readFile(TRADES, 'utf8');
    const parsed = JSON.parse(txt);
    arr = Array.isArray(parsed) ? parsed : [];
  } catch {} // empty file -> start fresh

  const exists = arr.some((r) => r.mint === row.mint && r.type === 'sell' && r.txid === row.txid);
  if (!exists) {
    arr.push(row);
    const tmp = TRADES + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(arr, null, 2));
    await fs.rename(tmp, TRADES);
    console.log(`Appended sell row for ${row.mint} tx=${row.txid}`);
  } else {
    console.log(`Sell row already present for ${row.mint} tx=${row.txid} — skipped`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
