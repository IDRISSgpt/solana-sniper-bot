// File: scripts/testUltra.mjs
// 2025-11 — Jupiter Ultra Diagnostic (fixed import issues)
// Purpose: Distinguish between Pro vs Ultra authorization vs real route issues.

import 'dotenv/config';
import { buildQuoteUrl } from '../bot/utils/jupBase.mjs';

const PRO_KEY = process.env.JUP_API_KEY || '';
const JUP_KEYS = (process.env.JUP_API_KEYS || '').split(',').map(s => s.trim()).filter(Boolean);
const ULTRA_KEY = process.env.ULTRA_API_KEY || JUP_KEYS[1] || JUP_KEYS[0] || '';

const BASE = (process.env.JUP_BASE_URL || 'https://api.jup.ag').replace(/\/+$/, '');
const INPUT_WSOL = 'So11111111111111111111111111111111111111112';
const SAMPLE_OUT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'; // USDC

async function safeFetch(url, keyLabel, apiKey) {
  const start = Date.now();
  try {
    const headers = { Accept: 'application/json', Origin: 'https://jup.ag' };
    if (apiKey) headers['x-api-key'] = apiKey;
    const res = await fetch(url, { headers, method: 'GET' });
    const ms = Date.now() - start;
    const txt = await res.text().catch(() => '');
    let body;
    try { body = JSON.parse(txt); } catch { body = txt; }
    const ok = res.ok && !(body && body.errorCode);
    console.log(`${ok ? '✅' : '❌'} [${keyLabel}] ${res.status} ${ms}ms`);
    if (!ok) console.log('→', (typeof body === 'string' ? body.slice(0, 400) : JSON.stringify(body).slice(0, 400)));
    return { ok, status: res.status, body };
  } catch (e) {
    console.log(`❌ [${keyLabel}] fetch error: ${e?.message || e}`);
    return { ok: false, error: e };
  }
}

async function run() {
  console.log('🔍 Jupiter Ultra/Pro diagnostic');
  console.log('BASE:', BASE);
  console.log('Pro key prefix:', PRO_KEY ? PRO_KEY.slice(0, 6) : '(none)');
  console.log('Ultra key prefix:', ULTRA_KEY ? ULTRA_KEY.slice(0, 6) : '(none)');
  console.log('-'.repeat(60));

  // build canonical quote URL (Pro /swap/v1/quote)
  const urlPro = buildQuoteUrl({
    inputMint: INPUT_WSOL,
    outputMint: SAMPLE_OUT,
    amount: 5_000_000,
    onlyDirectRoutes: false,
    restrictIntermediateTokens: false,
    slippageBps: 2000,
    maxAccounts: 64,
  }, BASE);

  // Ultra-specific path (some endpoints use /ultra/..., check both)
  const urlUltraQuote1 = `${BASE}/ultra/swap/v1/quote?inputMint=${INPUT_WSOL}&outputMint=${SAMPLE_OUT}&amount=5000000`;
  const urlUltraQuote2 = `${BASE}/swap/v1/quote?inputMint=${INPUT_WSOL}&outputMint=${SAMPLE_OUT}&amount=5000000`; // same path but will use ULTRA key

  console.log('\n--- Pro /swap/v1/quote (using JUP_API_KEY) ---');
  await safeFetch(urlPro, 'Pro-quote', PRO_KEY);

  console.log('\n--- Ultra attempt (explicit /ultra path) ---');
  await safeFetch(urlUltraQuote1, 'Ultra-quote(/ultra)', ULTRA_KEY);

  console.log('\n--- Ultra attempt (standard /swap path with ULTRA key) ---');
  await safeFetch(urlUltraQuote2, 'Ultra-quote(/swap + ULTRA key)', ULTRA_KEY);

  console.log('\n--- Ultra status endpoints ---');
  await safeFetch(`${BASE}/ultra/status`, 'Ultra-status', ULTRA_KEY);
  await safeFetch(`${BASE}/ultra/health`, 'Ultra-health', ULTRA_KEY);

  console.log('\nDone.');
}

run().catch(e => { console.error('Fatal:', e); process.exit(1); });
