// test-blockhash.mjs
import { Connection } from '@solana/web3.js';
import dotenv from 'dotenv';
dotenv.config();

const connection = new Connection(process.env.RPC_URL, 'confirmed');

try {
  const blockhash = await connection.getLatestBlockhash('confirmed');
  console.log('✅ getLatestBlockhash succeeded:', blockhash);
} catch (err) {
  console.error('❌ getLatestBlockhash failed:', err.message);
}
