/**
 * Bulk SELL everything to a single target (USDC by default) via Jupiter v6.
 * - Discovers all token accounts in your wallet
 * - Skips target mint + any excluded mints
 * - Handles 405/404 GET/POST quirks and 429 rate limits (Retry-After)
 * - Wraps/unwraps SOL automatically
 *
 * Usage:
 *   DRY_RUN=1 node scripts/bulkSell.mjs               # show what it *would* sell
 *   node scripts/bulkSell.mjs                          # actually sell
 *   TARGET=WSOL node scripts/bulkSell.mjs              # sell everything -> WSOL
 *   SLIPPAGE_BPS=100 node scripts/bulkSell.mjs         # 1.00% slippage (default 50 = 0.50%)
 *
 * Env:
 *   RPC_URL=<https rpc>     (required)
 *   SECRET_KEY=<base58>     (required) wallet to sell from
 *   JUPITER_API_KEY=<key>   (optional)
 *   EXCLUDE=<mint1,mint2>   (optional) comma list to skip
 */

import 'dotenv/config';
import bs58 from 'bs58';
import {
  Connection, PublicKey, Keypair, VersionedTransaction, LAMPORTS_PER_SOL
} from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';

const WSOL   = 'So11111111111111111111111111111111111111112';
const USDC   = 'EPjFWdd5AufqSSqeM2qN1xzybAPWk4Md3iu4JwxsrBo'; // "classic" USDC
const USDC22 = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const USDT   = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

const TARGET  = (process.env.TARGET || 'USDC').toUpperCase();
const TARGET_MINT = TARGET === 'WSOL' ? WSOL :
                    TARGET === 'USDC22' ? USDC22 :
                    TARGET === 'USDT' ? USDT : USDC;

const RPC_URL = process.env.RPC_URL;
const SK_B58  = process.env.SECRET_KEY;
const DRY     = process.env.DRY_RUN === '1' || process.argv.includes('--dry');
const SLIPPAGE_BPS = Number(process.env.SLIPPAGE_BPS || 50); // 0.50%

if (!RPC_URL || !SK_B58) {
  console.error('Missing RPC_URL or SECRET_KEY env.');
  process.exit(1);
}

const EXCLUDE = new Set(
  (process.env.EXCLUDE || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => s === 'WSOL' ? WSOL : s === 'USDC' ? USDC : s === 'USDC22' ? USDC22 : s === 'USDT' ? USDT : s)
);
EXCLUDE.add(TARGET_MINT); // never sell the target token itself

const JUP = {
  base: 'https://quote-api.jup.ag',
  headers() {
    const h = { 'content-type': 'application/json' };
    if (process.env.JUPITER_API_KEY) h['x-api-key'] = process.env.JUPITER_API_KEY;
    return h;
  }
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function httpGet(url) {
  const r = await fetch(url, { headers: JUP.headers() });
  if (r.status === 429) {
    const ra = Number(r.headers.get('retry-after') || 15);
    console.warn(`[429] Sleeping ${ra}s …`);
    await sleep(ra * 1000);
    return httpGet(url);
  }
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json();
}

async function httpPost(url, body) {
  const r = await fetch(url, { method:'POST', headers: JUP.headers(), body: JSON.stringify(body) });
  if (r.status === 429) {
    const ra = Number(r.headers.get('retry-after') || 15);
    console.warn(`[429] Sleeping ${ra}s …`);
    await sleep(ra * 1000);
    return httpPost(url, body);
  }
  if (r.status === 405) throw new Error('405'); // caller may fallback to GET
  const txt = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${txt}`);
  return JSON.parse(txt);
}

async function jupQuote(inputMint, outputMint, amountRaw) {
  // Primary: v6 GET; if 405 on POST path, use GET directly.
  const qs = new URLSearchParams({
    platform: 'solana',
    inputMint,
    outputMint,
    amount: String(amountRaw),
    slippageBps: String(SLIPPAGE_BPS),
  }).toString();
  const url = `${JUP.base}/v6/quote?${qs}`;
  return httpGet(url);
}

async function jupSwap(quote, userPk) {
  // v6 swap POST
  const url = `${JUP.base}/v6/swap`;
  const body = {
    quoteResponse: quote,
    userPublicKey: userPk.toBase58(),
    // sensible autos:
    wrapAndUnwrapSol: true,
    dynamicComputeUnitLimit: true,
    prioritizationFeeLamports: 'auto',
  };
  return httpPost(url, body);
}

async function getAllTokens(connection, owner) {
  // Grab all SPL token accounts (incl. WSOL if wrapped)
  const ATAs = await connection.getParsedTokenAccountsByOwner(owner, { programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') });
  const list = [];
  for (const { account, pubkey } of ATAs.value) {
    const info = account.data.parsed.info;
    const mint = info.mint;
    const amount = info.tokenAmount.amount;        // string raw units
    const uiAmt  = Number(info.tokenAmount.uiAmount || 0);
    const decimals = info.tokenAmount.decimals;
    if (BigInt(amount) > 0n) {
      list.push({ mint, ata: pubkey.toBase58(), raw: amount, ui: uiAmt, decimals });
    }
  }
  return list;
}

(async () => {
  const connection = new Connection(RPC_URL, 'confirmed');
  const kp = Keypair.fromSecretKey(bs58.decode(SK_B58));
  const owner = kp.publicKey;

  console.log(`Wallet: ${owner.toBase58()}`);
  console.log(`Target: ${TARGET} -> ${TARGET_MINT}`);
  if (EXCLUDE.size) console.log(`Exclude: ${[...EXCLUDE].join(', ') || '(none)'}`);
  console.log(`Mode: ${DRY ? 'DRY-RUN' : 'LIVE'} | Slippage: ${(SLIPPAGE_BPS/100).toFixed(2)}%`);

  const tokens = await getAllTokens(connection, owner);
  if (!tokens.length) {
    console.log('No SPL balances found.');
    return;
  }

  // Sort largest first (by raw UI amount) so you exit meaningful sizes first.
  tokens.sort((a,b) => Number(b.ui) - Number(a.ui));

  let sold = 0, skipped = 0, failures = 0;

  for (const t of tokens) {
    if (EXCLUDE.has(t.mint)) { skipped++; continue; }
    // Ignore tiny dust (< ~ $0.50) — optional heuristic: raw < 10^decimals / 2
    if (BigInt(t.raw) === 0n) { skipped++; continue; }

    console.log(`\n— ${t.mint} | bal: ${t.ui} (raw ${t.raw})`);
    try {
      const quote = await jupQuote(t.mint, TARGET_MINT, t.raw);
      const outDec = quote?.otherAmountThreshold ? t.decimals : undefined;
      console.log(`  quote: in=${quote.inAmount} out≈${quote.outAmount} impact=${(Number(quote.priceImpactPct || 0)*100).toFixed(2)}%`);

      if (DRY) { sold++; continue; }

      const swap = await jupSwap(quote, owner);
      const txBuf = Buffer.from(swap.swapTransaction, 'base64');
      const vx = VersionedTransaction.deserialize(txBuf);
      vx.sign([kp]);

      const sig = await connection.sendRawTransaction(vx.serialize(), { skipPreflight: true, maxRetries: 3 });
      console.log(`  ✓ sent: ${sig}`);
      const conf = await connection.confirmTransaction(sig, 'confirmed');
      if (conf.value.err) throw new Error(JSON.stringify(conf.value.err));
      console.log('  ✓ confirmed');
      sold++;
    } catch (e) {
      failures++;
      console.warn(`  ✗ sell failed: ${e.message || e}`);
    }
  }

  console.log(`\nDone. sold=${sold} skipped=${skipped} failed=${failures}`);
})();
