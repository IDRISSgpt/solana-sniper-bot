// File: scripts/jupWsolUsdc.mjs
import fetch from 'node-fetch';
import { Connection, VersionedTransaction, PublicKey } from '@solana/web3.js';
import { getKeypair } from '../bot/utils/wallet.mjs';
import dotenv from 'dotenv';
dotenv.config();

const RPC_URL = process.env.RPC_URL;
const connection = new Connection(RPC_URL, 'confirmed');
const keypair = getKeypair();
const JUP_URL = 'https://quote-api.jup.ag/swap/v1/swap';

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

(async () => {
  try {
    console.log(`[jupTest] Getting quote WSOL→USDC`);
    const quote = await fetch(`https://quote-api.jup.ag/swap/v1/quote?inputMint=${WSOL}&outputMint=${USDC}&amount=1000000&slippageBps=50`)
      .then(r => r.json());

    console.log(`[jupTest] Building swap tx...`);
    const swapRes = await fetch(JUP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey: keypair.publicKey.toBase58(),
        wrapAndUnwrapSol: true,
      }),
    }).then(r => r.json());

    const swapTx = VersionedTransaction.deserialize(Buffer.from(swapRes.swapTransaction, 'base64'));
    swapTx.sign([keypair]);

    const sig = await connection.sendTransaction(swapTx, { skipPreflight: true });
    console.log(`[jupTest] ✅ Swap sent! Signature: ${sig}`);
  } catch (err) {
    console.error(`[jupTest] ❌ Error:`, err);
  }
})();
