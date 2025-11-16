// File: scripts/test-jup-quote.mjs
// Robust Jupiter quote tester (tries multiple endpoints, uses API key envs)
// Usage:
//   node -r dotenv/config scripts/test-jup-quote.mjs --mint <MINT> [--amountSol 0.001] [--slippageBps 2000] [--direct 1]

import dotenv from 'dotenv';
dotenv.config();

const args = Object.fromEntries(
  process.argv.slice(2).map((a, i, arr) =>
    a.startsWith('--')
      ? [a.slice(2), arr[i + 1]?.startsWith('--') ? '1' : arr[i + 1]]
      : null
  ).filter(Boolean)
);

const WSOL = 'So11111111111111111111111111111111111111112';
const mint = String(args.mint || '').trim();
if (!mint) {
  console.error('Usage: --mint <outputMint> [--amountSol 0.001] [--slippageBps 2000] [--direct 1]');
  process.exit(2);
}

const amountSol = Number(args.amountSol ?? 0.001);
const slippageBps = Number(args.slippageBps ?? 2000);
const onlyDirect = String(args.direct ?? '1') === '1';

const lamports = Math.max(1, Math.round(amountSol * 1e9));

const qs = new URLSearchParams({
  inputMint: WSOL,
  outputMint: mint,
  amount: String(lamports),
  slippageBps: String(slippageBps),
  asLegacyTransaction: 'false',
  onlyDirectRoutes: onlyDirect ? 'true' : 'false',
  restrictIntermediateTokens: onlyDirect ? 'true' : 'false',
  maxAccounts: '64',
});

// Candidate endpoints to try (in order). Add/remove as needed.
const ENDPOINTS = [
  // official v6-ish quote host (may not resolve for you)
  'https://quote-api.jup.ag/v6/quote',
  // classic API host (may require API key / pro)
  'https://api.jup.ag/swap/v1/quote',
  // lite fallback that worked for you
  'https://lite-api.jup.ag/swap/v1/quote',
];

// pick api key env (common names)
const KEY = process.env.JUP_API_KEY || process.env.JUPITER_API_KEY || process.env.JUPITER_API_KEY || '';

async function tryEndpoint(baseUrl) {
  const url = `${baseUrl}?${qs.toString()}`;
  const headers = {};
  if (KEY) headers['x-api-key'] = KEY;
  try {
    const res = await fetch(url, { headers });
    const txt = await res.text().catch(() => '');
    if (!res.ok) {
      return { ok: false, status: res.status, statusText: res.statusText || '', body: txt };
    }
    // try parse JSON; if not JSON, return text preview
    try {
      const data = JSON.parse(txt);
      return { ok: true, data, url };
    } catch {
      return { ok: true, data: txt, url, parsed: false };
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

(async () => {
  for (const ep of ENDPOINTS) {
    process.stdout.write(`Trying ${ep} ... `);
    /* eslint-disable no-await-in-loop */
    const result = await tryEndpoint(ep);
    if (result.ok) {
      console.log('SUCCESS');
      console.log(JSON.stringify({ endpoint: ep, url: result.url, output: result.data }, null, 2));
      process.exit(0);
    } else {
      const summary = result.status ? `${result.status} ${result.statusText}` : (result.error || String(result.body || '').slice(0, 120));
      console.log(`FAIL (${summary})`);
    }
  }
  console.error('All endpoints failed. See above diagnostics.');
  process.exit(1);
})();
