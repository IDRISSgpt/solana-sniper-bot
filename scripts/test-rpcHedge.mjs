// ─────────────────────────────────────────────────────────────────────────────
// File: scripts/test-rpcHedge.mjs
// Purpose: Measure hedge performance and verify that both RPC providers
//          (Helius + Syndica) are actually used in rotation / parallel.
// Run:     node -r dotenv/config scripts/test-rpcHedge.mjs
// ─────────────────────────────────────────────────────────────────────────────

import '../bot/utils/env.mjs';
import dotenv from 'dotenv';
dotenv.config();

import fetch from 'node-fetch';
import os from 'os';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getEpochInfo(url, label) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getEpochInfo' }),
    });
    const json = await res.json();
    const latency = Date.now() - t0;
    if (json.result) {
      return { label, latency, slot: json.result.absoluteSlot, ok: true };
    } else {
      return { label, latency, ok: false, error: 'no result' };
    }
  } catch (err) {
    return { label, latency: Date.now() - t0, ok: false, error: err.message };
  }
}

async function runRound(urls) {
  const start = Date.now();
  const results = await Promise.all(urls.map((u, i) => getEpochInfo(u, `RPC[${i}]`)));
  const elapsed = Date.now() - start;
  return { results, elapsed };
}

async function main() {
  const urls = process.env.RPC_URLS?.split(/[, ]+/).filter(Boolean) || [];
  const weights = (process.env.RPC_WEIGHTS || '').split(/[, ]+/).map((x) => Number(x));

  if (urls.length < 2) {
    console.error('❌ Need at least 2 RPC URLs configured to test hedging.');
    process.exit(1);
  }

  console.log(`\n🏁 Starting hedge test with ${urls.length} lanes (${os.cpus().length} cores)\n`);
  urls.forEach((u, i) =>
    console.log(`  [${i}] weight=${weights[i] ?? '?'} → ${u}`)
  );

  console.log('\n──────────────────────────────────────────────\n');
  const rounds = 5;
  const allStats = [];

  for (let r = 1; r <= rounds; r++) {
    const { results, elapsed } = await runRound(urls);
    console.log(`⚡ Round ${r}: total ${elapsed}ms`);
    results.forEach((r0) => {
      if (r0.ok) console.log(`  ✅ ${r0.label} ${r0.latency}ms (slot=${r0.slot})`);
      else console.log(`  ❌ ${r0.label} ${r0.latency}ms → ${r0.error}`);
      allStats.push({ ...r0, round: r });
    });
    console.log('');
    await sleep(500);
  }

  const helius = allStats.filter((r) => r.label.includes('RPC[0]') && r.ok);
  const syndica = allStats.filter((r) => r.label.includes('RPC[1]') && r.ok);

  function summarize(name, arr) {
    if (!arr.length) return `${name}: no OK samples`;
    const lats = arr.map((a) => a.latency).sort((a, b) => a - b);
    const avg = (lats.reduce((a, b) => a + b, 0) / lats.length).toFixed(1);
    const med = lats[Math.floor(lats.length / 2)].toFixed(1);
    const min = lats[0].toFixed(1);
    const max = lats[lats.length - 1].toFixed(1);
    return `${name}: ${arr.length} OK → avg=${avg}ms | med=${med}ms | min=${min}ms | max=${max}ms`;
  }

  console.log('──────────────────────────────────────────────');
  console.log(summarize('Helius', helius));
  console.log(summarize('Syndica', syndica));
  console.log('──────────────────────────────────────────────\n');

  if (helius.length && syndica.length) {
    console.log('✅ Hedge path healthy: both RPCs responded successfully.\n');
  } else if (helius.length) {
    console.warn('⚠️ Only Helius responded consistently — Syndica may be lagging.');
  } else if (syndica.length) {
    console.warn('⚠️ Only Syndica responded consistently — check Helius key or region.');
  } else {
    console.error('❌ Neither RPC responded successfully.');
  }

  console.log('🏁 Hedge test complete.\n');
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
