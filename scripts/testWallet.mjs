// File: scripts/testWallet.mjs
// Purpose: End-to-end diagnostic for wallet.mjs
// ✅ Tests keypair loading, balance read, RPC health, and send pipeline (DRY_RUN)
// Run with: node -r dotenv/config scripts/testWallet.mjs

import '../bot/utils/env.mjs';
import dotenv from 'dotenv';
dotenv.config();

import {
  getKeypair,
  getPublicKeyString,
  getWalletBalance,
  sendRawTransaction,
  getRpcStats,
  getSendConnection,
} from '../bot/utils/wallet.mjs';
import { log } from '../bot/utils/logger.mjs';
import { VersionedTransaction, TransactionMessage } from '@solana/web3.js';

console.log(`\n🧠  Wallet Diagnostic — ${new Date().toISOString()}\n`);

(async () => {
  try {
    /* ───────────────────────── Step 1 ───────────────────────── */
    console.log('== Step 1. Load Keypair ==');
    const kp = getKeypair();
    const pubkey = getPublicKeyString();
    console.log(`✅ Wallet loaded: ${pubkey}`);

    /* ───────────────────────── Step 2 ───────────────────────── */
    console.log('\n== Step 2. Get Balance ==');
    const balLamports = await getWalletBalance('confirmed');
    const balSol = balLamports / 1e9;
    console.log(`💰 Balance: ${balSol.toFixed(6)} SOL`);

    /* ───────────────────────── Step 3 ───────────────────────── */
    console.log('\n== Step 3. RPC Status ==');
    const rpcStats = getRpcStats();
    console.table(rpcStats);

    /* ───────────────────────── Step 4 ───────────────────────── */
    console.log('\n== Step 4. DRY_RUN Send Test ==');
    try {
      const connection = getSendConnection('processed');
      const blockhash = (await connection.getLatestBlockhash()).blockhash;

      const message = new TransactionMessage({
        payerKey: kp.publicKey,
        recentBlockhash: blockhash,
        instructions: [], // empty TX
      }).compileToV0Message();

      const dummyTx = new VersionedTransaction(message);

      const sig = await sendRawTransaction(dummyTx, {
        dryRun: true,
        allowEngine: false,
      });
      console.log(`✅ DRY_RUN send simulated successfully: ${sig}`);
    } catch (e) {
      console.warn(
        `⚠️  DRY_RUN send failed (expected in sandbox): ${e?.message || e}`
      );
    }

    /* ───────────────────────── Step 5 ───────────────────────── */
    console.log('\n== Step 5. AI + Engine Detection ==');
    try {
      const engine = await import('../bot/utils/engineSubmitter.mjs').catch(
        () => null
      );
      const aiGate = await import('../bot/utils/aiGate.mjs').catch(() => null);
      console.log(`Engine available: ${!!(engine && engine.attemptBuyViaEngine)}`);
      console.log(`AI Gate available: ${!!(aiGate && aiGate.scoreAndDecide)}`);
    } catch (e) {
      console.warn('⚠️  AI/Engine import check failed', e);
    }

    /* ───────────────────────── Summary ───────────────────────── */
    console.log('\n== Summary ==');
    console.log(
      `✔ Wallet: ${pubkey}\n✔ Balance: ${balSol.toFixed(
        6
      )} SOL\n✔ RPCs: ${Object.keys(rpcStats).length} active\n✔ DRY_RUN: ${
        process.env.DRY_RUN ?? 'false'
      }`
    );

    console.log('\n✅ Wallet diagnostic complete.\n');
  } catch (err) {
    log(`❌ Wallet diagnostic error: ${err?.message || err}`, 'ERROR');
    console.error(err);
  }
})();
