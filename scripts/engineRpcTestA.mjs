// scripts/engineRpcTestA.mjs
import 'dotenv/config';
import fetch from 'node-fetch';

const BASE = (process.env.JITO_ENGINE_BASE_URL || '').replace(/\/+$/, '');
const PATH = process.env.JITO_ENGINE_BUNDLES_PATH || '/api/v1/bundles';
const URL = `${BASE}${PATH}`;
const KEY = process.env.JITO_ENGINE_API_KEY || '';

async function run() {
  if (!BASE) throw new Error('JITO_ENGINE_BASE_URL missing in .env');

  const payload = {
    jsonrpc: '2.0',
    id: 1,
    method: 'submitBundle',
    params: {
      transactions: [] // empty for smoke; server should return a clear validation error if method is correct
    }
  };

  const res = await fetch(URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(KEY ? { Authorization: `Bearer ${KEY}` } : {})
    },
    body: JSON.stringify(payload),
    // keep short timeout in your shell if needed
  });

  const text = await res.text();
  console.log('STATUS', res.status, res.statusText);
  console.log('BODY', text);
}

run().catch(e => {
  console.error('ERR', e?.message || e);
  process.exit(1);
});
