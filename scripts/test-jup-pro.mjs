// File: scripts/test-jup-pro.mjs
// Purpose: Jupiter Pro API health & latency monitor (loop-enabled).
// Usage:
//   node -r dotenv/config scripts/test-jup-pro.mjs
//   node -r dotenv/config scripts/test-jup-pro.mjs --loop
//
// Features:
//   - Prints active tier, key, latency, outAmount
//   - Rotation + quota snapshot
//   - Optional --loop mode for 10s continuous checks

import 'dotenv/config';
import fetch from 'node-fetch';
import { performance } from 'perf_hooks';
import { jupCurrentApiKey, jupRotateKey, jupQuotaStatus } from '../bot/utils/rateLimiters.mjs';

const args = process.argv.slice(2);
const loopMode = args.includes('--loop');
const tier = process.env.JUP_TIER || 'PRO';
const baseUrl = process.env.JUP_BASE_URL || 'https://api.jup.ag';
const quotePath = process.env.JUP_QUOTE_PATH || '/swap/v1/quote';
const url = `${baseUrl.replace(/\/$/, '')}${quotePath}?inputMint=So11111111111111111111111111111111111111112&outputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&amount=1000000`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runOnce(iter = 1) {
  const key = jupCurrentApiKey();
  const headers = {
    accept: 'application/json',
    'user-agent': 'solana-sniper-bot/diagnostic',
    origin: 'https://jup.ag',
    referer: 'https://jup.ag/swap/',
    'x-api-key': key,
  };

  console.log(`\n🔁 [${new Date().toISOString()}] Jupiter Pro Diagnostic #${iter}`);
  console.log(`──────────────────────────────────────────────`);
  console.log(`Active Tier: ${tier}`);
  console.log(`Base URL   : ${baseUrl}`);
  console.log(`API Key    : ${key ? key.slice(0, 8) + '…' : '(none found)'}`);
  console.log(`Endpoint   : ${quotePath}`);

  const t0 = performance.now();
  try {
    const res = await fetch(url, { headers, timeout: 8000 });
    const latency = (performance.now() - t0).toFixed(1);
    const text = await res.text();
    console.log(`🌐 HTTP Status: ${res.status} | ⏱️  Latency: ${latency} ms`);

    if (res.status === 200) {
      try {
        const json = JSON.parse(text);
        console.log(`💰 outAmount: ${json.outAmount}`);
        console.log(`✅ Jupiter Pro key works fine.`);
      } catch {
        console.log(`✅ Status 200 (non-JSON body):`, text.slice(0, 150));
      }
    } else {
      console.log(`⚠️  Non-200 response:`, text.slice(0, 200));
    }
  } catch (e) {
    console.error(`❌ Fetch error:`, e.message || e);
  }

  const snapshot = jupQuotaStatus();
  console.log(`\nQuota Snapshot:`, JSON.stringify(snapshot, null, 2));

  const next = jupRotateKey();
  console.log(`Next key (after rotation): ${next ? next.slice(0, 8) + '…' : '(none)'}`);
  console.log(`──────────────────────────────────────────────\n`);
}

if (loopMode) {
  console.log('🔁 Loop mode active (interval = 10s)');
  let i = 1;
  while (true) {
    await runOnce(i++);
    await sleep(10000);
  }
} else {
  await runOnce();
}
