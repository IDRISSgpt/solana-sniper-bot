// scripts/test-jup-variants.mjs
import dotenv from 'dotenv';
dotenv.config();
const fetchImpl = globalThis.fetch || (await import('node-fetch')).default;

const WSOL = 'So11111111111111111111111111111111111111112';
const out = process.argv[2];
if (!out) {
  console.error('Usage: node -r dotenv/config scripts/test-jup-variants.mjs <MINT>');
  process.exit(2);
}
const KEY = process.env.JUP_API_KEY || '';
const base = 'https://api.jup.ag/swap/v1/quote';

const combos = [];
const amounts = [1000000, 5000000, 10000000]; // 0.001, 0.005, 0.01 SOL
const slippages = [200, 500, 2500];
const directOptions = [true, false];
const restrictOptions = [true, false];
const maxAccounts = [32, 64];

for (const amount of amounts) for (const s of slippages) for (const direct of directOptions)
  for (const restrict of restrictOptions) for (const ma of maxAccounts)
    combos.push({ amount, slippageBps: s, onlyDirectRoutes: direct, restrictIntermediateTokens: restrict, maxAccounts: ma });

async function testOne(c) {
  const qs = new URLSearchParams({
    inputMint: WSOL,
    outputMint: out,
    amount: String(c.amount),
    slippageBps: String(c.slippageBps),
    asLegacyTransaction: 'false',
    onlyDirectRoutes: c.onlyDirectRoutes ? 'true' : 'false',
    restrictIntermediateTokens: c.restrictIntermediateTokens ? 'true' : 'false',
    maxAccounts: String(c.maxAccounts),
  });
  const url = `${base}?${qs.toString()}`;
  const headers = { 'Content-Type': 'application/json' };
  if (KEY) headers['x-api-key'] = KEY;
  try {
    const res = await fetchImpl(url, { headers });
    const text = await res.text();
    const ok = res.ok;
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { ok, status: res.status, url, body: parsed, combo: c };
  } catch (err) {
    return { ok: false, status: 0, error: String(err), combo: c };
  }
}

(async () => {
  console.log('Testing', out, 'combos=', combos.length);
  for (const c of combos) {
    const r = await testOne(c);
    if (r.ok) {
      console.log('=== ROUTE FOUND ===');
      console.log(JSON.stringify({ combo: r.combo, status: r.status, body: r.body }, null, 2));
      process.exit(0);
    } else {
      console.log(`no-route: status=${r.status} combo=${JSON.stringify(r.combo)}`);
    }
  }
  console.error('No combo produced route.');
  process.exit(1);
})();
