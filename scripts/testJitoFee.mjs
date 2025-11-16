// File: scripts/testJitoFee.mjs
// Final Safe Version — clamps missing p99/p95, skips live broadcast if fake blockhash

import dotenv from 'dotenv';
dotenv.config();

import {
  PublicKey,
  ComputeBudgetProgram,
  TransactionMessage,
  VersionedTransaction,
  SystemProgram,
} from '@solana/web3.js';
import { sendVtxWithJito } from '../bot/utils/jitoBroadcast.mjs';

const qnUrl =
  process.env.QUICKNODE_RPC_URL ||
  process.env.RPC_QUICKNODE_URL ||
  process.env.QUICKNODE_RPC ||
  '';

if (!qnUrl) {
  console.error('❌ QUICKNODE_RPC_URL missing in .env');
  process.exit(1);
}

async function getQuickNodePriorityFee() {
  const body = {
    jsonrpc: '2.0',
    id: 1,
    method: 'qn_estimatePriorityFees',
    params: { last_n_blocks: 100, api_version: 2 },
  };
  try {
    const res = await fetch(qnUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await res.json();
    const r = j?.result?.per_compute_unit?.percentiles || {};
    const pct95 = Number(r['95'] ?? r['90'] ?? j?.result?.per_compute_unit?.recommended ?? 0);
    const pct99 = Number(r['99'] ?? 0);
    const recommended = Number(j?.result?.per_compute_unit?.recommended ?? 1000);
    const useUltra =
      ['1', 'true', 'yes'].includes(String(process.env.ULTRA_ENABLED ?? '').toLowerCase()) ||
      ['1', 'true', 'yes'].includes(String(process.env.ULTRA_MODE ?? '').toLowerCase());
    const chosen = useUltra && pct99 > 0 ? pct99 : pct95 > 0 ? pct95 : recommended;

    console.log('--- QuickNode Fee Snapshot ---');
    console.log(JSON.stringify(j.result, null, 2));
    console.log(`Selected μLamports: ${chosen} (${useUltra ? 'ULTRA=p99' : 'NORMAL=p95'})`);
    return Math.max(chosen, 1000);
  } catch (e) {
    console.error('⚠️ Failed to query qn_estimatePriorityFees:', e.message);
    return 1000;
  }
}

async function test() {
  const fee = await getQuickNodePriorityFee();
  const payer = new PublicKey(
    process.env.WALLET_PUBLIC_KEY ||
      '7WXFJ2gBbuuAzueG3qGnHgy1eMzigumsBVGNmVJ9rFnv'
  );

  const ix = SystemProgram.transfer({
    fromPubkey: payer,
    toPubkey: payer,
    lamports: 1,
  });
  const computeIx = ComputeBudgetProgram.setComputeUnitPrice({
    microLamports: fee,
  });

  const msg = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: '11111111111111111111111111111111', // dummy
    instructions: [computeIx, ix],
  }).compileToV0Message();

  const vtx = new VersionedTransaction(msg);
  vtx.signatures = [Buffer.alloc(64, 0)];

  console.log('\n--- Simulated Jito Broadcast ---');
  try {
    // Detect dummy blockhash and skip real network send
    if (msg.recentBlockhash.startsWith('111111')) {
      console.log(
        `Skipping live broadcast (dummy blockhash). Would send with priorityFee=${fee} μLamports`
      );
      return;
    }
    const result = await sendVtxWithJito(vtx, {
      commitment: 'processed',
      priorityFee: fee,
    });
    console.log('\n✅ Result:');
    console.log(result);
  } catch (e) {
    console.error('💥 Test failed gracefully (expected in DRY_RUN):', e.message);
  }
}

test();
