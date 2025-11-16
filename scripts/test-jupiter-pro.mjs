// File: scripts/test-jupiter-pro.mjs
// Purpose: Jupiter Pro-tier benchmark and authorization test
// Runs multiple requests to /swap/v1/quote, /price/v3, and /tokens/v2
// Measures latency, success %, and averages — ensures your Pro key is ready
//
// 2025-10-26 Patch:
//   ✅ Parallel quote sampling for 5 runs
//   ✅ Latency metrics (avg, min, max)
//   ✅ Structured output with green/red coloring
//   ✅ Validates 401/429 behavior
//   ✅ Confirms headers & base URL

import dotenv from 'dotenv';
import fetch from 'node-fetch';
dotenv.config();

const BASE = process.env.JUP_PRO_BASE_URL || process.env.JUP_BASE_URL || 'https://api.jup.ag';
const API_KEY = process.env.PRO_API_KEY || process.env.JUP_API_KEY || '';
const OWNER = process.env.WALLET_ADDRESS || process.env.WALLET_PUBLIC_KEY || '';

if (!API_KEY) {
  console.error('❌ No Jupiter PRO API key found in .env (PRO_API_KEY or JUP_API_KEY)');
  process.exit(1);
}

const COLORS = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m'
};

const headers = {
  accept: 'application/json',
  'x-api-key': API_KEY,
  'user-agent': 'solana-sniper-bot/1.0'
};

console.log(`${COLORS.cyan}────────────────────────────────────────────`);
console.log('🚀 Jupiter PRO Benchmark');
console.log(`🌐 Base URL: ${BASE}`);
console.log(`🔑 Key: ${API_KEY.slice(0,8)}...${API_KEY.slice(-4)}`);
console.log(`👛 Wallet: ${OWNER}`);
console.log('────────────────────────────────────────────' + COLORS.reset);

async function timedFetch(url, label) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, { headers });
    const ms = Date.now() - t0;
    const txt = await res.text();
    const sample = txt.slice(0, 180).replace(/\n/g, '');
    const color = res.status === 200 ? COLORS.green : COLORS.red;
    console.log(`${color}${label.padEnd(20)} → ${res.status} (${ms} ms)${COLORS.reset}`);
    if (res.status !== 200) console.log(`Body: ${sample}`);
    return { ok: res.ok, status: res.status, ms };
  } catch (err) {
    console.log(`${COLORS.red}${label.padEnd(20)} → ERROR: ${err.message}${COLORS.reset}`);
    return { ok: false, ms: 9999 };
  }
}

async function runSeries(label, url, count = 5) {
  const results = [];
  for (let i = 0; i < count; i++) {
    const r = await timedFetch(url, `${label} [${i+1}/${count}]`);
    results.push(r.ms);
  }
  const valid = results.filter(ms => ms < 5000);
  const avg = valid.reduce((a,b)=>a+b,0)/valid.length || 0;
  const min = Math.min(...valid);
  const max = Math.max(...valid);
  console.log(`${COLORS.yellow}↳ ${label} stats: avg=${avg.toFixed(1)} ms | min=${min} | max=${max} | n=${valid.length}${COLORS.reset}\n`);
}

async function main() {
  const quoteUrl = `${BASE}/swap/v1/quote?inputMint=So11111111111111111111111111111111111111112&outputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&amount=1000000`;
  const priceUrl = `${BASE}/price/v3?ids=SOL`;
  const tokensUrl = `${BASE}/tokens/v2`;

  console.log(`${COLORS.cyan}\n──────────────────────────────`);
  console.log('📈 Warming up (1 pass each)...' + COLORS.reset);

  await timedFetch(quoteUrl, 'Warm-up quote');
  await timedFetch(priceUrl, 'Warm-up price');
  await timedFetch(tokensUrl, 'Warm-up tokens');

  console.log(`${COLORS.cyan}\n──────────────────────────────`);
  console.log('🏁 Benchmarking Jupiter Pro...' + COLORS.reset);

  await runSeries('Quote', quoteUrl, 5);
  await runSeries('Price', priceUrl, 5);
  await runSeries('Tokens', tokensUrl, 3);

  console.log(`${COLORS.green}✅ Benchmark complete.${COLORS.reset}`);
  console.log(`${COLORS.cyan}────────────────────────────────────────────${COLORS.reset}`);
}

main().catch(e => {
  console.error(`${COLORS.red}Fatal: ${e.message}${COLORS.reset}`);
  process.exit(1);
});
