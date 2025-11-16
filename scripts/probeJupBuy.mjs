// scripts/probeJupBuy.mjs
// Jupiter v6 probe: WSOL -> USDC with proper v6 parsing & headers.
// Usage: node scripts/probeJupBuy.mjs USDC 0.02

import dotenv from 'dotenv';
dotenv.config({ override: true });
import { quoteV6, swapV6 } from '../bot/utils/jupiterV6.mjs';

import fetch from 'node-fetch';
import { VersionedTransaction } from '@solana/web3.js';
import { getKeypair } from '../bot/utils/wallet.mjs';
import { getConnection, broadcastRawTransaction } from '../bot/utils/rpcRouter.mjs';

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const [outSym = 'USDC', amtStr = '0.02'] = process.argv.slice(2);
const amountSol = Number(amtStr);
if (outSym.toUpperCase() !== 'USDC' || !Number.isFinite(amountSol) || amountSol <= 0) {
  console.error('Usage: node scripts/probeJupBuy.mjs USDC 0.02');
  process.exit(1);
}
const lamportsIn = Math.round(amountSol * 1e9);

const H = {
  'Origin': 'https://jup.ag',
  'User-Agent': 'Mozilla/5.0',
  'Accept': 'application/json',
};

const slippageBps = Number(process.env.PROBE_SLIPPAGE_BPS || 2000);
const maxAccounts = Number(process.env.PROBE_MAX_ACCOUNTS || 24);

async function getQuoteV6() {
  const url = new URL('https://quote-api.jup.ag/swap/v1/quote');
  url.search = new URLSearchParams({
    inputMint: WSOL,
    outputMint: USDC,
    amount: String(lamportsIn),
    swapMode: 'ExactIn',
    slippageBps: String(slippageBps),
    maxAccounts: String(maxAccounts),
  }).toString();

  const r = await fetch(url.toString(), { headers: H });
  const text = await r.text();
  if (!r.ok) throw new Error(`quote http ${r.status}: ${text.slice(0,180)}`);

  let q;
  try { q = JSON.parse(text); } catch { throw new Error('quote json parse failed'); }
  // v6 returns a single object with routePlan[]
  const hasPlan = Array.isArray(q?.routePlan) && q.routePlan.length > 0;
  if (!hasPlan) throw new Error('quote: routePlan is empty');

  return q; // full quoteResponse needed for /swap/v1/swap
}

async function buildAndSendSwap(quoteResponse) {
  const owner = getKeypair();
  const conn = getConnection('confirmed');

  const body = {
    userPublicKey: owner.publicKey.toBase58(),
    wrapAndUnwrapSol: true,
    quoteResponse,                         // v6 expects the FULL quote object
    dynamicComputeUnitLimit: true,
    dynamicSlippage: false,
    prioritizationFeeLamports: 'auto',
  };

  const r = await fetch('https://quote-api.jup.ag/swap/v1/swap', {
    method: 'POST',
    headers: { ...H, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const j = await r.json().catch(() => null);
  if (!r.ok || !j?.swapTransaction) {
    throw new Error(`swap build failed: ${r.status} ${JSON.stringify(j)?.slice(0,180)}`);
  }

  const raw = Buffer.from(j.swapTransaction, 'base64');
  const vtx = VersionedTransaction.deserialize(raw);
  vtx.sign([owner]);

  const sig = await broadcastRawTransaction(vtx, {
    commitment: 'confirmed',
    skipPreflight: false,
    fanout: Number(process.env.RPC_BROADCAST_FANOUT || 2),
    maxRetries: 3,
  });

  await conn.confirmTransaction(sig, 'confirmed');
  return sig;
}

(async () => {
  console.log(`[probeJupBuy] 🔎 Quoting WSOL -> USDC for ${amountSol} SOL …`);
  try {
    const quote = await getQuoteV6();
    const labels = (quote.routePlan || [])
      .map(p => p?.swapInfo?.label)
      .filter(Boolean).join(' -> ') || '(n/a)';
    console.log(`[probeJupBuy] ✅ Route via ${labels}. Building swap…`);

    const sig = await buildAndSendSwap(quote);
    console.log(`[probeJupBuy] ✅ Sent! https://solscan.io/tx/${sig}`);
  } catch (e) {
    console.log(`[probeJupBuy] ✖ ${e?.message || e}`);
    process.exit(2);
  }
})();
