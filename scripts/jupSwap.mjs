/**
 * === ULTRA-MIN SWAP v2 ===
 * Gets minimal quote (platform/input/output/amount) then POSTs /swap/v1/swap.
 * Usage:
 *   node scripts/jupSwap.mjs WSOL USDC 0.001
 */

import 'dotenv/config';
import fs from 'fs';
import { Connection, VersionedTransaction, Keypair } from '@solana/web3.js';

// Known-good mints
const WSOL   = 'So11111111111111111111111111111111111111112';
const USDC   = 'EPjFWdd5AufqSSqeM2qN1xzybAPWk4Md3iu4JwxsrBo';
const USDC22 = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const USDT   = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const JUP    = 'JUP4Fb2cqiRUca6DcALRuwQnx3h6vu4Q2sxkKXo1Bk';
const BONK   = 'DezXAZ8z7PzsZ91qCELJwgxuc5Rpy5VQ8xPCKqNEr9n';

const SYMBOLS = {
  WSOL:   { mint: WSOL,   decimals: 9 },
  USDC:   { mint: USDC,   decimals: 6 },
  USDC22: { mint: USDC22, decimals: 6 },
  USDT:   { mint: USDT,   decimals: 6 },
  JUP:    { mint: JUP,    decimals: 6 },
  BONK:   { mint: BONK,   decimals: 5 },
};

function toMint(s){ const k=(s||'').toUpperCase(); return SYMBOLS[k]?.mint || s; }
function toDecimals(s){ const k=(s||'').toUpperCase(); return SYMBOLS[k]?.decimals ?? 9; }

function loadKeypair() {
  const kpPath = process.env.KEYPAIR_PATH || process.env.WALLET_PATH;
  if (!kpPath) { console.error('Missing KEYPAIR_PATH or WALLET_PATH in .env'); process.exit(1); }
  const secret = Uint8Array.from(JSON.parse(fs.readFileSync(kpPath, 'utf8')));
  return Keypair.fromSecretKey(secret);
}

async function minimalQuote(inputMint, outputMint, inDec, amountUi) {
  const amountBase = BigInt(Math.floor(amountUi * 10 ** inDec));
  const params = new URLSearchParams({
    platform: 'solana',
    inputMint,
    outputMint,
    amount: amountBase.toString(),
  });
  const url = `https://quote-api.jup.ag/swap/v1/quote?${params.toString()}`;
  const headers = process.env.JUPITER_API_KEY
    ? { 'content-type': 'application/json', 'x-api-key': process.env.JUPITER_API_KEY }
    : { 'content-type': 'application/json' };

  const res = await fetch(url, { headers });
  const text = await res.text();
  if (!res.ok) {
    console.error('[jupSwap] URL:', url);
    throw new Error(`HTTP ${res.status} ${text}`);
  }
  console.log('[jupSwap] Quote URL:', url);
  return JSON.parse(text);
}

async function doSwap(quote) {
  if (!process.env.RPC_URL) { console.error('Missing RPC_URL in .env'); process.exit(1); }
  const connection = new Connection(process.env.RPC_URL, 'confirmed');
  const keypair = loadKeypair();

  const headers = process.env.JUPITER_API_KEY
    ? { 'content-type': 'application/json', 'x-api-key': process.env.JUPITER_API_KEY }
    : { 'content-type': 'application/json' };

  const swapBody = {
    quoteResponse: quote,
    userPublicKey: keypair.publicKey.toBase58(),
    wrapAndUnwrapSol: true,
    asLegacyTransaction: false,
    useSharedAccounts: true,
  };

  const swapRes = await fetch('https://quote-api.jup.ag/swap/v1/swap', {
    method: 'POST',
    headers,
    body: JSON.stringify(swapBody),
  });
  const text = await swapRes.text();
  if (!swapRes.ok) throw new Error(`Swap error ${swapRes.status}: ${text}`);

  const { swapTransaction, recentBlockhash, lastValidBlockHeight } = JSON.parse(text);
  if (!swapTransaction) throw new Error(`Missing swapTransaction: ${text}`);

  const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, 'base64'));
  tx.sign([keypair]);

  const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight:false, maxRetries:3 });
  console.log('✓ Sent swap TX:', sig);

  try {
    if (recentBlockhash && lastValidBlockHeight) {
      await connection.confirmTransaction({ signature:sig, blockhash:recentBlockhash, lastValidBlockHeight }, 'confirmed');
    } else {
      await connection.confirmTransaction(sig, 'confirmed');
    }
    console.log('✓ Confirmed.');
  } catch (e) {
    console.warn('Confirmation warning:', e?.message || e);
    console.log('Signature:', sig);
  }
}

// CLI
const fromArg = (process.argv[2] || 'WSOL').toUpperCase();
const toArg   = (process.argv[3] || 'USDC').toUpperCase();
const amtUi   = Number(process.argv[4] || '0.001');

const inDec      = toDecimals(fromArg);
const inputMint  = toMint(fromArg);
const outputMint = toMint(toArg);

minimalQuote(inputMint, outputMint, inDec, amtUi)
  .then(doSwap)
  .catch(e => { console.error('[jupSwap] Error:', e.message || e); process.exit(1); });
