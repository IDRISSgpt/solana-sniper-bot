// scripts/engineTryPaths.mjs
import 'dotenv/config';
import fetch from 'node-fetch';

const BASE = (process.env.JITO_ENGINE_BASE_URL || '').replace(/\/+$/, '');
const PATHS = [
  process.env.JITO_ENGINE_BUNDLES_PATH || '/api/v1/bundles',
  '/', // try root JSON-RPC
  '/rpc', // try /rpc
];

const payload = {
  jsonrpc: '2.0',
  id: Date.now(),
  method: 'submitBundle',
  params: { transactions: [] }
};

async function tryOne(path) {
  const url = BASE + (path === '/' ? '/' : path);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const text = await res.text().catch(()=>'');
    console.log('TRY', url, '=>', res.status, text.slice(0,300));
  } catch (e) {
    console.warn('ERR', url, e.message || e);
  }
}

(async () => {
  for (const p of PATHS) {
    await tryOne(p);
    await new Promise(r => setTimeout(r, 300));
  }
})();
