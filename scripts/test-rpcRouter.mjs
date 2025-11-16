// ──────────────────────────────────────────────────────────────────────────────
// File: scripts/test-rpcRouter.mjs
// Purpose: Deep diagnostic + speed test for bot/utils/rpcRouter.mjs
// Usage  : node scripts/test-rpcRouter.mjs
// Output : Latency per provider (Helius vs QuickNode) + connection health.
// ──────────────────────────────────────────────────────────────────────────────

import dotenv from 'dotenv';
dotenv.config({ override: true });
import { performance } from 'perf_hooks';
import chalk from 'chalk';
import { Connection } from '@solana/web3.js';
import {
  getConnection,
  getPrimaryConnection,
  rpcStatus,
  currentRpcUrl,
  currentWsUrl,
  getHealthyRpcVerbose
} from '../bot/utils/rpcRouter.mjs';

// ──────────────────────────────────────────────────────────────────────────────
// Helper
// ──────────────────────────────────────────────────────────────────────────────
async function latencyTest(label, fn, arg) {
  const t0 = performance.now();
  try {
    const res = arg ? await fn(arg) : await fn();
    console.log(chalk.green(`✅ ${label} OK in ${(performance.now() - t0).toFixed(1)} ms`));
    return res;
  } catch (e) {
    console.log(chalk.red(`❌ ${label} failed: ${e?.message}`));
  }
}

async function rpcPing(name, url) {
  const conn = new Connection(url, 'confirmed');
  const t0 = performance.now();
  try {
    await conn.getSlot();
    const ms = performance.now() - t0;
    console.log(`${chalk.cyan(name)} slot latency: ${ms.toFixed(1)} ms`);
    return ms;
  } catch (e) {
    console.log(chalk.red(`${name} failed: ${e?.message}`));
    return Infinity;
  }
}

async function runSpeedTest() {
  const heliusUrls = (process.env.RPC_HELIUS_URL || '')
    .split(/[, ]+/)
    .filter(Boolean);
  const quickUrls = (process.env.QUICKNODE_RPC_URL || '')
    .split(/[, ]+/)
    .filter(Boolean);

  const tests = [];

  for (const u of heliusUrls) tests.push(rpcPing('Helius', u));
  for (const u of quickUrls) tests.push(rpcPing('QuickNode', u));

  const results = await Promise.allSettled(tests);
  const latencies = results.map(r => (r.value ?? Infinity));
  const valid = latencies.filter(v => Number.isFinite(v));

  if (valid.length) {
    const avg = (valid.reduce((a, b) => a + b, 0) / valid.length).toFixed(1);
    console.log(`\n⚡️ Avg latency across providers: ${avg} ms`);
  }

  const fastest = Math.min(...valid);
  if (fastest < Infinity) {
    console.log(`🏁 ${chalk.green('Fastest provider:')} ${latencies.indexOf(fastest) === 0 ? 'Helius' : 'QuickNode'} (${fastest.toFixed(1)} ms)`);
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Main
// ──────────────────────────────────────────────────────────────────────────────
(async () => {
  console.log(chalk.cyanBright('\n🏁 rpcRouter Diagnostic — Helius + QuickNode\n'));

  await latencyTest('getPrimaryConnection()', getPrimaryConnection, 'confirmed');
  await latencyTest('getConnection()', getConnection, 'confirmed');

  const verbose = await getHealthyRpcVerbose();
  console.log('\n🔍 getHealthyRpcVerbose():', verbose);

  console.log('\n📡 currentRpcUrl():', chalk.yellow(currentRpcUrl()));
  console.log('📡 currentWsUrl():', chalk.yellow(currentWsUrl()));

  console.log(chalk.cyan('\n📊 rpcStatus snapshot:'));
  try {
    const s = await rpcStatus();
    console.log(JSON.stringify(s, null, 2));
    const helius = s.endpoints.filter(e => e.host.includes('helius')).length;
    const qn = s.endpoints.filter(e => e.host.includes('quicknode')).length;
    console.log(chalk.green(`\n🟢 Helius: ${helius} endpoint(s)`));
    console.log(chalk.green(`🟡 QuickNode: ${qn} endpoint(s)`));
  } catch (e) {
    console.log(chalk.red('rpcStatus() failed:'), e?.message);
  }

  console.log(chalk.cyan('\n🚀 Running live RPC speed test...'));
  await runSpeedTest();

  console.log(chalk.cyan('\n🩺 Heartbeat: should be running in background (12 s interval)'));
  console.log(chalk.green('✅ Test complete.\n'));
})();
