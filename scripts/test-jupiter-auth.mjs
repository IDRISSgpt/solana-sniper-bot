// ─────────────────────────────────────────────────────────────
// File: scripts/test-jupiter-auth.mjs
// Purpose: Verify Jupiter Pro ↔ Ultra API key authorization.
// Usage:   node -r dotenv/config scripts/test-jupiter-auth.mjs
// ─────────────────────────────────────────────────────────────

import '../bot/utils/env.mjs';
import fetch from 'node-fetch';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const jupProUrl =
  process.env.JUP_BASE_URL?.replace(/\/$/, '') +
  (process.env.JUP_QUOTE_PATH || '/swap/v1/quote') +
  '?inputMint=So11111111111111111111111111111111111111112&outputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&amount=1000000';

const ultraHoldingsUrl =
  process.env.ULTRA_BASE_URL?.replace(/\/$/, '') +
  (process.env.ULTRA_HOLDINGS_PATH || '/ultra/v1/holdings') +
  `?owner=${process.env.WALLET_ADDRESS}`;

const divider = (title) => {
  const line = '─'.repeat(title.length + 4);
  console.log(`\n${line}\n  ${title}\n${line}`);
};

async function testEndpoint(name, url, headers) {
  divider(name);
  console.log('URL:', url);
  console.log('Headers:', headers);

  const t0 = Date.now();
  try {
    const res = await fetch(url, { headers, timeout: 8000 });
    const ms = Date.now() - t0;
    console.log(`Status: ${res.status} (${ms} ms)`);

    let text = await res.text();
    try {
      const json = JSON.parse(text);
      console.log('Body:', JSON.stringify(json, null, 2).slice(0, 800));
    } catch {
      console.log('Body (raw):', text.slice(0, 400));
    }

    if (res.status === 200) console.log('✅ Authorized');
    else if (res.status === 401) console.log('❌ Unauthorized (401)');
    else console.log(`⚠️ Other status: ${res.status}`);
  } catch (err) {
    console.error('❌ Request failed:', err.message || err);
  }
}

(async () => {
  divider('🌐 Jupiter Pro Quote Test');
  await testEndpoint(
    'Jupiter Pro',
    jupProUrl,
    {
      'x-api-key': process.env.JUP_API_KEY || process.env.PRO_API_KEY || '',
      accept: 'application/json',
      'user-agent': 'solana-sniper-bot/1.0',
    }
  );

  await sleep(1500);

  divider('🚀 Jupiter Ultra Holdings Test');
  await testEndpoint(
    'Jupiter Ultra',
    ultraHoldingsUrl,
    {
      'X-API-KEY': process.env.ULTRA_API_KEY || process.env.JUP_API_KEY || '',
      accept: 'application/json',
      'user-agent': 'solana-sniper-bot/1.0',
    }
  );

  console.log('\n🧩 Done.\n');
})();
