// File: scripts/test-jupiter-ultra.mjs
// Purpose: Deep diagnostic of Jupiter Pro + Ultra API key authorization and endpoint health
// Compatible with Jupiter Pro/Ultra documentation (https://dev.jup.ag)
//
// Patch (2025-10-26):
//   ✅ Uses correct Ultra parameter names (query → /ultra/v1/search?query=SOL&limit=1)
//   ✅ Adds tokenAccountAddresses[] for /ultra/v1/holdings
//   ✅ Skips non-existent /routers if 404 (normal)
//   ✅ Unified colored log and timing
//   ✅ Auto-detects keys from env JUP_API_KEYS and ULTRA_API_KEY
//   ✅ Clear structured output for both Pro and Ultra lanes

import dotenv from 'dotenv';
import fetch from 'node-fetch';
dotenv.config();

function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

const ULTRA_BASE = process.env.ULTRA_BASE_URL || 'https://api.jup.ag/ultra';
const PRO_BASE   = process.env.PRO_BASE_URL   || 'https://api.jup.ag';
const OWNER      = process.env.WALLET_ADDRESS || process.env.WALLET_PUBLIC_KEY || '';
const ULTRA_KEY  = process.env.ULTRA_API_KEY  || process.env.JUP_API_KEY || '';
let JUP_KEYS     = [];

try {
  if (process.env.JUP_API_KEYS) {
    try { JUP_KEYS = JSON.parse(process.env.JUP_API_KEYS); }
    catch { JUP_KEYS = String(process.env.JUP_API_KEYS).split(',').map(s => s.trim()).filter(Boolean); }
  }
} catch {}
if (!JUP_KEYS.length && process.env.JUP_API_KEY) JUP_KEYS = [process.env.JUP_API_KEY];

console.log('[env] ✅ Loaded');
console.log(`[env] 🌐 ULTRA_BASE_URL=${ULTRA_BASE}`);
console.log(`[env] 🌐 PRO_BASE_URL=${PRO_BASE}`);
console.log(`[env] 🔑 Keys detected: ${JUP_KEYS.length || 1}`);

const COLORS = {
  reset: '\x1b[0m',
  blue: '\x1b[34m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  red: '\x1b[31m'
};

async function safeFetch(url, headers = {}, label = '') {
  const start = Date.now();
  try {
    const res = await fetch(url, { headers });
    const ms = Date.now() - start;
    let body;
    try { body = await res.text(); } catch { body = '(no body)'; }
    let display = body.slice(0, 240).replace(/\n/g, '');
    console.log(`🔹 ${label}`);
    console.log(`URL: ${url}`);
    console.log(`Key: ${headers['x-api-key']?.slice(0,8)}...`);
    console.log(`Status: ${res.status} (${ms} ms)`);
    console.log(`Body: ${display}`);
    console.log('');
    return { ok: res.ok, status: res.status };
  } catch (err) {
    console.log(`${COLORS.red}❌ ${label} failed: ${err.message}${COLORS.reset}`);
    return { ok: false, error: err.message };
  }
}

async function testUltra(key) {
  const headers = {
    accept: 'application/json',
    'X-API-KEY': key,
    'user-agent': 'solana-sniper-bot/1.0'
  };

  console.log('\n────────────────────────────────────────');
  console.log(`🚀 ULTRA ENDPOINT TESTS (${key.slice(0,8)}...)`);

  await safeFetch(`${ULTRA_BASE}/v1/search?query=SOL&limit=1`, headers, 'Ultra /search');
  await safeFetch(`${ULTRA_BASE}/v1/holdings?owner=${OWNER}&tokenAccountAddresses[]=So11111111111111111111111111111111111111112`, headers, 'Ultra /holdings');
  await safeFetch(`${ULTRA_BASE}/v1/routers`, headers, 'Ultra /routers (may 404)');
}

async function testPro(key) {
  const headers = {
    accept: 'application/json',
    'x-api-key': key,
    'user-agent': 'solana-sniper-bot/1.0'
  };

  console.log('\n────────────────────────────────────────');
  console.log(`⚙️  PRO ENDPOINT TESTS (${key.slice(0,8)}...)`);

  await safeFetch(`${PRO_BASE}/swap/v1/quote?inputMint=So11111111111111111111111111111111111111112&outputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&amount=1000`, headers, 'Pro /swap/v1/quote');
  await safeFetch(`${PRO_BASE}/price/v3?ids=SOL`, headers, 'Pro /price/v3');
  await safeFetch(`${PRO_BASE}/tokens/v2`, headers, 'Pro /tokens/v2');
}

async function main() {
  const keys = [...new Set([ULTRA_KEY, ...JUP_KEYS].filter(Boolean))];
  for (const key of keys) {
    console.log('\n────────────────────────────────────────────────────────────');
    console.log(`🧩 Testing Jupiter key: ${key.slice(0,8)}...${key.slice(-4)}`);
    await testUltra(key);
    await testPro(key);
    console.log(`${COLORS.green}✅ Finished key: ${key.slice(0,8)}...${key.slice(-4)}${COLORS.reset}`);
  }
  console.log('\n────────────────────────────────────────────────────────────');
  console.log('🧩 Test completed.');
}

main().catch(e => {
  console.error(`${COLORS.red}Fatal: ${e.message}${COLORS.reset}`);
  process.exit(1);
});
