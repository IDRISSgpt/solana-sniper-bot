// File: scripts/checkMainnet.mjs
import dotenv from 'dotenv';
dotenv.config({ override: true });

import { Connection, PublicKey } from '@solana/web3.js';

const RPC = process.env.RPC_URL;
if (!RPC) {
  console.error('❌ No RPC_URL in .env');
  process.exit(1);
}

const conn = new Connection(RPC, 'confirmed');
const USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const RAYDIUM_V4 = new PublicKey('RVKd61ztZW9Biv6j4zZz4dKKdTqvJdtpXwo1j3gt9M8');

async function getWithBackoff(fn, tries = 6) {
  let delay = 500;
  for (let i = 1; i <= tries; i++) {
    try {
      return await fn();
    } catch (e) {
      const msg = String(e?.message || e);
      if (msg.includes('429') || /Too Many Requests/i.test(msg)) {
        console.log(`Server responded with 429. Retrying after ${delay}ms...`);
        await new Promise(r => setTimeout(r, delay));
        delay = Math.min(delay * 2, 4000);
        continue;
      }
      throw e;
    }
  }
  throw new Error('Retries exhausted');
}

(async () => {
  console.log('RPC_URL:', RPC);

  let version = {};
  try {
    version = await getWithBackoff(() => conn.getVersion());
  } catch (e) {
    console.log('Node version fetch failed:', e?.message || e);
  }
  console.log('Node version:', version);

  try {
    const usdcAcc = await getWithBackoff(() => conn.getAccountInfo(USDC_MINT));
    console.log('USDC mint account exists?', !!usdcAcc);

    const rayProg = await getWithBackoff(() => conn.getAccountInfo(RAYDIUM_V4));
    console.log('Raydium v4 program exists?', !!rayProg);

    if (usdcAcc && rayProg) {
      console.log('✅ This RPC looks like mainnet-beta.');
      process.exit(0);
    } else {
      console.log('➡️  This RPC is NOT mainnet-beta (or rate-limited so hard we could not verify).');
      process.exit(2);
    }
  } catch (e) {
    console.log('Check failed:', e?.message || e);
    process.exit(2);
  }
})();
