// scripts/testJupBase.mjs
// Purpose: Quick diagnostic to verify Jupiter Pro-tier configuration and headers.

import '../bot/utils/env.mjs';
import {
  JUP_BASE_URL,
  JUP_TIER,
  JUP_HEADERS,
  makeJupHeaders,
  applyJupHeaders,
  buildQuoteUrl,
  jupHeadersForTelemetry,
} from '../bot/utils/jupBase.mjs';
import fetch from 'node-fetch';

console.log('🔍 Testing Jupiter base configuration...\n');

console.log('Base URL:      ', JUP_BASE_URL);
console.log('Detected Tier: ', JUP_TIER);
console.log('Telemetry Info:', jupHeadersForTelemetry());
console.log('\nHeaders Preview:\n', JSON.stringify(JUP_HEADERS, null, 2));

const quoteUrl = buildQuoteUrl({
  inputMint: 'So11111111111111111111111111111111111111112', // SOL
  outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  amount: 1000000, // 0.001 SOL
  slippageBps: 2000,
});

console.log('\nSample Quote URL:\n', quoteUrl);

try {
  console.log('\n🔗 Fetching quote...');
  const res = await fetch(quoteUrl, { headers: makeJupHeaders() });
  console.log('HTTP status:', res.status);
  const data = await res.json();
  console.log('✅ Response keys:', Object.keys(data));
  console.log('🧩 routes count:', Array.isArray(data.data) ? data.data.length : 'n/a');
} catch (e) {
  console.error('❌ Fetch failed:', e.message || e);
}

console.log('\n✅ Done.\n');
