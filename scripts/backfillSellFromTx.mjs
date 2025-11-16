// scripts/backfillSellFromTx.mjs
// Usage:
//   TG_DISABLE_POLLING=true node scripts/backfillSellFromTx.mjs <MINT> <TXID> [sellFraction=1]
// It fetches the transaction, estimates out SOL, and appends a SELL row to data/trades.json.

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { Connection, PublicKey } from '@solana/web3.js';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const ROOT       = process.cwd();

const MINT = process.argv[2];
const TXID = process.argv[3];
const FRACTION = Math.min(1, Math.max(0, parseFloat(process.argv[4] ?? '1')));

if (!MINT || !TXID) {
  console.error(`Usage:
  TG_DISABLE_POLLING=true node scripts/backfillSellFromTx.mjs <MINT> <TXID> [sellFraction=1]`);
  process.exit(1);
}

const TRADES = path.join(ROOT, 'data', 'trades.json');
const RPC = process.env.HELIUS_RPC_URL || process.env.SOLANA_RPC_URL || process.env.RPC_URL || 'https://api.mainnet-beta.solana.com';

function readTrades() {
  try { return fs.existsSync(TRADES) ? JSON.parse(fs.readFileSync(TRADES, 'utf8') || '[]') : []; }
  catch { return []; }
}
function writeTrades(rows) {
  fs.mkdirSync(path.dirname(TRADES), { recursive: true });
  fs.writeFileSync(TRADES, JSON.stringify(rows, null, 2));
}

const WSOL = 'So11111111111111111111111111111111111111112';

function approxOutSolFromMeta(meta) {
  if (!meta) return null;
  // Primary heuristic: lamport delta of owner wallet (index 0 usually signer)
  // Fallback: sum of pre/post balance diffs across writable accounts (crude).
  try {
    const pre0 = meta.preBalances?.[0] ?? 0;
    const post0= meta.postBalances?.[0] ?? 0;
    const fee  = meta.fee ?? 0;
    const delta = post0 - pre0 + fee; // account for fee paid
    if (Number.isFinite(delta)) {
      const got = -delta;              // negative delta means SOL received elsewhere; keep simple
      if (got > 0) return got / 1e9;
    }
  } catch {}
  return null;
}

async function main() {
  const conn = new Connection(RPC, 'confirmed');
  const tx = await conn.getTransaction(TXID, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
  if (!tx || !tx.meta) {
    console.error('Could not fetch tx meta; writing SELL row with outAmount=null');
  }
  const outSol = approxOutSolFromMeta(tx?.meta) ?? null;

  const rows = readTrades();
  rows.push({
    mint: MINT,
    type: 'sell',
    buyAmount: null,
    sellAmount: outSol,         // may be null; still useful as a marker
    profit: null,               // your PnL job can fill this later
    txid: TXID,
    symbol: '',
    timestamp: Date.now(),
    time: new Date().toISOString(),
    feeBuyLamports: null,
    feeSellLamports: tx?.meta?.fee ?? null,
    feeBuySol: null,
    feeSellSol: tx?.meta?.fee != null ? tx.meta.fee / 1e9 : null,
    venue: 'ultra',
    sellFraction: FRACTION
  });
  writeTrades(rows);
  console.log('✅ Backfilled SELL row into data/trades.json');
}

main().catch(e => {
  console.error('backfill error:', e?.message || e);
  process.exit(1);
});
