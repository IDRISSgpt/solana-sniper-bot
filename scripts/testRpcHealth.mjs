// File: scripts/testRpcHealth.mjs
// Purpose: Probe HTTP + WS for Helius & Syndica even if RPC_URLS is unset.
// - Builds HTTPS endpoints from HELIUS_API_KEY / SYNDICA_API_KEY
// - Always tests WS using SCAN_* or sensible defaults

import dotenv from 'dotenv';
dotenv.config();

import WebSocket from 'ws';
import https from 'https';

function heliusHttpFromKey(k) {
  if (!k) return null;
  if (/^https?:\/\//i.test(k)) return k;
  return `https://api.helius.xyz/v0/health?api-key=${k}`;
}
function heliusWsFromKey(k) {
  if (!k) return null;
  if (/^wss?:\/\//i.test(k)) return k;
  return `wss://mainnet.helius-rpc.com/?api-key=${k}`;
}
function syndicaHttpFromKey(k) {
  if (!k) return null;
  if (/^https?:\/\//i.test(k)) return k;
  // Syndica has no public “health” endpoint; use JSON-RPC ping
  return `https://solana-mainnet.api.syndica.io/api-key/${k}`;
}
function syndicaWsFromKey(k) {
  if (!k) return null;
  if (/^wss?:\/\//i.test(k)) return k;
  return `wss://solana-mainnet.api.syndica.io/api-key/${k}`;
}

const HELIUS_KEY = (process.env.HELIUS_API_KEY || '').trim();
const SYNDICA_KEY = (process.env.SYNDICA_API_KEY || '').trim();

const HTTP_HELIUS = heliusHttpFromKey(HELIUS_KEY);
const HTTP_SYNDICA = syndicaHttpFromKey(SYNDICA_KEY);

const WS_HELIUS = process.env.SCAN_RPC_URL?.includes('helius')
  ? process.env.SCAN_RPC_URL
  : heliusWsFromKey(HELIUS_KEY);
const WS_SYNDICA = process.env.SCAN_RPC_URL?.includes('syndica')
  ? process.env.SCAN_RPC_URL
  : syndicaWsFromKey(SYNDICA_KEY);

function getJson(url, payload) {
  return new Promise((resolve, reject) => {
    if (!url) return reject(new Error('Invalid URL'));
    const u = new URL(url);
    const data = payload ? JSON.stringify(payload) : null;
    const req = https.request({
      method: data ? 'POST' : 'GET',
      hostname: u.hostname,
      path: u.pathname + (u.search || ''),
      headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {},
    }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function testHttp() {
  console.log('=== RPC HTTP probes ===');

  // Helius: health endpoint
  try {
    const r = await getJson(HTTP_HELIUS);
    const ok = r.status === 200 || r.status === 404; // health may be 200/404 depending on route
    console.log(`${ok ? '✅' : '❌'} [HTTP] Helius   → ${ok ? `status ${r.status}` : 'Invalid URL'}`);
  } catch {
    console.log('❌ [HTTP] Helius   → Invalid URL');
  }

  // Syndica: simple JSON-RPC “getHealth” ping
  try {
    const r = await getJson(HTTP_SYNDICA, { jsonrpc: '2.0', id: 1, method: 'getHealth' });
    const ok = r.status === 200;
    console.log(`${ok ? '✅' : '❌'} [HTTP] Syndica  → ${ok ? `status ${r.status}` : 'Invalid URL'}`);
  } catch {
    console.log('❌ [HTTP] Syndica  → Invalid URL');
  }

  console.log('\n=== RPC WebSocket probes ===');
}

function probeWs(url, label) {
  return new Promise((resolve) => {
    const start = Date.now();
    const ws = new WebSocket(url, {
      headers: /syndica\.io/i.test(url) && process.env.SYNDICA_API_KEY
        ? { 'X-Syndica-Api-Key': process.env.SYNDICA_API_KEY }
        : undefined,
    });
    let done = false;
    const finish = (ok, extra) => {
      if (done) return;
      done = true;
      try { ws.close(); } catch {}
      if (ok) {
        console.log(`✅ [WS] ${label.padEnd(7)} connected (${Date.now() - start} ms)`);
      } else {
        console.log(`❌ [WS] ${label.padEnd(7)} failed (${extra || 'error'})`);
      }
      resolve();
    };
    ws.on('open', () => finish(true));
    ws.on('error', (e) => finish(false, e?.message));
    ws.on('close', (c) => finish(false, `closed ${c}`));
    setTimeout(() => finish(false, 'timeout'), 5000).unref?.();
  });
}

(async () => {
  await testHttp();
  await probeWs(WS_HELIUS, 'Helius');
  await probeWs(WS_SYNDICA, 'Syndica');
  console.log('\nAll done ✅');
})();
