// ─────────────────────────────────────────────────────────────────────────────
// File: scripts/whichRpc.mjs
// Purpose: Diagnostic helper to inspect which RPC and Jupiter keys are active.
// Run: node -r dotenv/config scripts/whichRpc.mjs
// ─────────────────────────────────────────────────────────────────────────────

import '../bot/utils/env.mjs';
import dotenv from 'dotenv';
dotenv.config();

import { log } from '../bot/utils/logger.mjs';
import fetch from 'node-fetch';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function testRpc(url, label) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getEpochInfo' })
    });
    const json = await res.json();
    const t1 = Date.now() - t0;
    if (json.result) {
      console.log(`✅ ${label} responded OK in ${t1}ms (slot=${json.result.absoluteSlot})`);
    } else {
      console.warn(`⚠️ ${label} responded but no result (status ${res.status})`);
    }
  } catch (err) {
    console.error(`❌ ${label} failed → ${err.message}`);
  }
}

async function testJupKey(key, idx = 0) {
  const label = idx === 0 ? 'Pro' : 'Ultra';
  const url = `https://api.jup.ag/swap/v1/quote?inputMint=So11111111111111111111111111111111111111112&outputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&amount=1000000&slippageBps=2000&swapMode=ExactIn&onlyDirectRoutes=true`;
  const t0 = Date.now();
  try {
    const res = await fetch(url, { headers: { 'x-api-key': key } });
    const txt = await res.text();
    const t1 = Date.now() - t0;
    if (res.status === 200) {
      console.log(`✅ Jupiter ${label} key OK (${t1}ms)`);
    } else {
      console.warn(`⚠️ Jupiter ${label} key ${res.status} → ${txt.slice(0, 120)}...`);
    }
  } catch (e) {
    console.error(`❌ Jupiter ${label} key failed: ${e.message}`);
  }
}

async function main() {
  console.log('🔎 Checking configured lanes and keys...\n');

  const heliusKeys = process.env.HELIUS_API_KEYS?.split(/[, ]+/).filter(Boolean) || [];
  const syndicaKeys = process.env.SYNDICA_API_KEYS?.split(/[, ]+/).filter(Boolean) || [];
  const jupKeys = process.env.JUP_API_KEYS?.split(/[, ]+/).filter(Boolean) || [];
  const rpcUrls = process.env.RPC_URLS?.split(/[, ]+/).filter(Boolean) || [];
  const weights = (process.env.RPC_WEIGHTS || '').split(/[, ]+/).map(x => Number(x));

  console.log(`💠 Helius keys:   ${heliusKeys.length} → ${heliusKeys.map(k => k.slice(0,8)+'…').join(', ')}`);
  console.log(`💠 Syndica keys:  ${syndicaKeys.length} → ${syndicaKeys.map(k => k.slice(0,8)+'…').join(', ')}`);
  console.log(`💠 Jupiter keys:  ${jupKeys.length} → ${jupKeys.map(k => k.slice(0,8)+'…').join(', ')}\n`);

  if (rpcUrls.length) {
    console.log('🌐 RPC URLs & weights:');
    rpcUrls.forEach((u, i) => console.log(`  [${i}] ${u} (weight=${weights[i] ?? '?'})`));
  }

  console.log('\n──────────────────────────────────────────────\n');
  console.log('Testing RPC lanes...\n');
  for (let i = 0; i < rpcUrls.length; i++) {
    await testRpc(rpcUrls[i], `RPC[${i}]`);
    await sleep(500);
  }

  console.log('\n──────────────────────────────────────────────\n');
  console.log('Testing Jupiter keys...\n');
  for (let i = 0; i < jupKeys.length; i++) {
    await testJupKey(jupKeys[i], i);
    await sleep(500);
  }

  console.log('\n✅ Diagnostics complete.\n');
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
