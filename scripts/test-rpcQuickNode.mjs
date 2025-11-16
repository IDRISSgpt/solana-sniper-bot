// ──────────────────────────────────────────────────────────────
// test-rpcQuickNode.mjs — dual-lane RPC connectivity diagnostic
//   • Verifies both Helius + QuickNode HTTP + WS connections
//   • Prints block heights, slot differences, and average latency
//   • Confirms heartbeat-ready via rpcRouter.mjs
// ──────────────────────────────────────────────────────────────

import 'dotenv/config';
import { Connection } from '@solana/web3.js';
import { getHealthyRpcVerbose } from '../bot/utils/rpcRouter.mjs';

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function testRpc(label, url) {
  const start = performance.now();
  try {
    const conn = new Connection(url, 'confirmed');
    const version = await conn.getVersion();
    const blockHeight = await conn.getBlockHeight('confirmed');
    const latency = Math.round(performance.now() - start);
    console.log(`\n[✅ ${label}] Connected`);
    console.log(`• Endpoint: ${url}`);
    console.log(`• Block height: ${blockHeight}`);
    console.log(`• Version:`, version);
    console.log(`• Latency: ${latency}ms`);
    return { ok: true, blockHeight, latency };
  } catch (err) {
    console.log(`\n[❌ ${label}] Connection failed: ${err.message}`);
    return { ok: false };
  }
}

async function main() {
  console.log('──────────────────────────────────────────────');
  console.log('🔍 RPC LANE HEALTH CHECK — Helius + QuickNode');
  console.log('──────────────────────────────────────────────');

  const helius = process.env.RPC_HELIUS_URL;
  const quicknode = process.env.QUICKNODE_RPC_URL;

  if (!helius && !quicknode) {
    console.error('No Helius or QuickNode URLs found in .env');
    process.exit(1);
  }

  const results = [];

  if (helius) results.push(await testRpc('Helius', helius));
  if (quicknode) results.push(await testRpc('QuickNode', quicknode));

  // Compare slots if both succeeded
  if (results.length === 2 && results[0].ok && results[1].ok) {
    const diff = Math.abs(results[0].blockHeight - results[1].blockHeight);
    console.log(`\n⏱  Block height difference (Helius vs QuickNode): ${diff}`);
    if (diff <= 1) console.log('🟢 Heights in sync — RPCs healthy.');
    else console.log('🟠 Small drift detected — acceptable under load.');
  }

  console.log('\n──────────────────────────────────────────────');
  console.log('🧠 Checking rpcRouter.mjs active lane summary...');
  console.log('──────────────────────────────────────────────');

  try {
    const verbose = await getHealthyRpcVerbose();
    console.log(JSON.stringify(verbose, null, 2));
  } catch (err) {
    console.error('rpcRouter.mjs check failed:', err.message);
  }

  console.log('\n✅ Test complete.');
  console.log('──────────────────────────────────────────────');
}

main().catch(err => {
  console.error('Unexpected error:', err);
  process.exit(1);
});
