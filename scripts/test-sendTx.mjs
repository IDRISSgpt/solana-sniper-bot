// ─────────────────────────────────────────────────────────────
// File: scripts/test-sendTx.mjs
// Purpose: End-to-end sendTx path tester (Jito → Helius → QuickNode → RPC)
// Safe to run with DRY_RUN=1; will NOT broadcast any real transactions.
// ─────────────────────────────────────────────────────────────

import '../bot/utils/env.mjs';
import dotenv from 'dotenv';
dotenv.config();

import { sendTx } from '../bot/utils/sendTx.mjs';
import { VersionedTransaction, SystemProgram, TransactionMessage, PublicKey } from '@solana/web3.js';
import { getPrimaryConnection } from '../bot/utils/rpcRouter.mjs';
import { log } from '../bot/utils/logger.mjs';

async function buildDummyTx() {
  const conn = getPrimaryConnection('confirmed');
  const kp = (await import('../bot/utils/wallet.mjs')).getKeypair
    ? await (await import('../bot/utils/wallet.mjs')).getKeypair()
    : null;
  if (!kp) throw new Error('No keypair available');
  const payer = kp.publicKey;

  // Fake self-transfer of 0 lamports for testing
  const ix = SystemProgram.transfer({
    fromPubkey: payer,
    toPubkey: payer,
    lamports: 0,
  });

  const msg = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: (await conn.getLatestBlockhash()).blockhash,
    instructions: [ix],
  }).compileToV0Message();

  const vtx = new VersionedTransaction(msg);
  return vtx;
}

async function main() {
  console.log('\n──────────────────────────────────────────────');
  console.log('🚀 sendTx.mjs Integration Test (safe mode)');
  console.log('──────────────────────────────────────────────');
  console.log('DRY_RUN=', process.env.DRY_RUN, '| FORCE_REAL=', process.env.FORCE_REAL);
  console.log('Active RPC lanes:', process.env.RPC_URLS);

  const vtx = await buildDummyTx();

  // Optionally test all lanes explicitly
  const lanes = ['JITO', 'HELIUS_FAST', 'QUICKNODE', 'RPC_FALLBACK'];

  for (const lane of lanes) {
    console.log('\n────────────────────────────');
    console.log(`🧪 Testing lane: ${lane}`);
    console.log('────────────────────────────');

    switch (lane) {
      case 'JITO':
        process.env.JITO_ENABLED = 'true';
        process.env.SENDER_URL = 'https://sender.helius-rpc.com/fast';
        break;

      case 'HELIUS_FAST':
        process.env.JITO_ENABLED = 'false';
        process.env.SENDER_URL = 'https://sender.helius-rpc.com/fast';
        break;

      case 'QUICKNODE':
        process.env.JITO_ENABLED = 'false';
        process.env.SENDER_URL =
          'https://warmhearted-quick-flower.solana-mainnet.quiknode.pro/90ba1bef1425f86694ffbb45e45a751087218245/';
        break;

      case 'RPC_FALLBACK':
        process.env.JITO_ENABLED = 'false';
        process.env.SENDER_URL = '';
        break;
    }

    try {
      const sig = await sendTx(null, vtx, {
        confirmAfter: true,
        confirmTimeoutMs: 4000,
        broadcastFanout: 2,
      });
      console.log(`✅ Lane ${lane} simulated OK → sig=${sig}`);
    } catch (e) {
      console.log(`❌ Lane ${lane} failed: ${e.message}`);
    }
  }

  console.log('\n✅ Test complete.');
}

main().catch((e) => {
  console.error('Test script error:', e);
});
