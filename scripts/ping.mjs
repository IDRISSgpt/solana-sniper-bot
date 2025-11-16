// File: scripts/ping.mjs
import { Connection, LAMPORTS_PER_SOL, SystemProgram, Transaction } from '@solana/web3.js';
import { getKeypair } from '../bot/utils/wallet.mjs';
import dotenv from 'dotenv';
dotenv.config();

const RPC_URL = process.env.RPC_URL;
const connection = new Connection(RPC_URL, 'confirmed');
const keypair = getKeypair();

(async () => {
  try {
    console.log(`[ping] Sending 0.0001 SOL to self...`);
    const tx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: keypair.publicKey,
        toPubkey: keypair.publicKey,
        lamports: 0.0001 * LAMPORTS_PER_SOL,
      })
    );

    const sig = await connection.sendTransaction(tx, [keypair]);
    console.log(`[ping] ✅ Sent! Signature: ${sig}`);
  } catch (err) {
    console.error(`[ping] ❌ Error:`, err);
  }
})();
