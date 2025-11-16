// File: scripts/testMomentum.mjs
// ───────────────────────────────────────────────────────────────
// Purpose: Live test for momentumGate.mjs
// Usage:
//   node -r dotenv/config scripts/testMomentum.mjs <mint_address>
//
// Example:
//   node -r dotenv/config scripts/testMomentum.mjs 7xKXvgqLhG7p2CPbmS7VkgCqz8VxFp7YQdEMfn6XRcGz
//
// Output:
//   🧠 MomentumGate Live Test
//   Pass: true / false / soft
//   Reason: <why>
//   Metrics: {...}
//   TTL / cache size summary
// ───────────────────────────────────────────────────────────────

import '../bot/utils/env.mjs';
import { log } from '../bot/utils/logger.mjs';
import { checkMomentum, momentumCacheStats } from '../bot/utils/momentumGate.mjs';

// pretty printer
function printObj(obj, indent = 2) {
  try { console.log(JSON.stringify(obj, null, indent)); }
  catch { console.log(obj); }
}

async function main() {
  const mint = process.argv[2];
  if (!mint) {
    console.error('❌ Usage: node -r dotenv/config scripts/testMomentum.mjs <mint>');
    process.exit(1);
  }

  console.log('\n🧠  MomentumGate Live Test');
  console.log('───────────────────────────────────────────────');

  try {
    const start = Date.now();
    const res = await checkMomentum(mint);
    const dur = (Date.now() - start).toFixed(1);

    console.log(`Mint: ${mint}`);
    console.log(`⏱️  Duration: ${dur} ms`);
    console.log(`✅ Pass: ${res.pass}`);
    console.log(`⚠️  Soft: ${res.soft}`);
    console.log(`🧩 Why: ${res.why}`);
    if (res.reasons?.length) console.log(`🔸 Reasons: ${res.reasons.join(', ')}`);
    if (res.metrics) { console.log('📊 Metrics:'); printObj(res.metrics); }
    if (res.wsHint) console.log('🌐 WS Hint: true');
    if (res.virtualLp) console.log(`💧 Virtual LP: ${res.virtualLp.toFixed(4)} SOL`);
    if (res.error) console.log(`❗ Error: ${res.error}`);

    const stats = momentumCacheStats();
    console.log(`\nCache Stats → size=${stats.size} ttlMs=${stats.ttlMs}`);
    console.log('───────────────────────────────────────────────\n');
  } catch (err) {
    console.error(`\n❌ Error: ${String(err.message || err)}\n`);
  }
}

main().then(() => process.exit(0));
