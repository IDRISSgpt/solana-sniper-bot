// ──────────────────────────────────────────────────────────────────────────────
// Script: testSafety.mjs (looping dashboard mode)
// Purpose: Continuously monitor token safety scores and LP changes.
// Usage:
//   node -r dotenv/config scripts/testSafety.mjs <mint1> [mint2 ...]
// Example:
//   node -r dotenv/config scripts/testSafety.mjs DezXAZ8z7PnrnRJjz3wT7uQzJjzDtzYwYQ1F1c9gKjLc EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
//
// Behavior:
//   • Re-runs every 60 seconds (configurable via SAFETY_LOOP_INTERVAL_MS)
//   • Clears cache between rounds
//   • Prints LP/score deltas
//   • Safe to stop anytime with Ctrl+C
// ──────────────────────────────────────────────────────────────────────────────

import '../bot/utils/env.mjs';
import { log } from '../bot/utils/logger.mjs';
import {
  checkTokenSafetyDetailed,
  clearSafetyCache,
  safetyCacheStats
} from '../bot/utils/safetyCheck.mjs';
import { performance } from 'perf_hooks';

const INTERVAL_MS = Math.max(15_000, Number(process.env.SAFETY_LOOP_INTERVAL_MS ?? 60_000));

const args = process.argv.slice(2);
if (args.length === 0) {
  console.log('Usage: node -r dotenv/config scripts/testSafety.mjs <mint1> [mint2 ...]');
  process.exit(0);
}

const lastState = new Map();

console.log('\n🧠  SafetyCheck Live Loop');
console.log('─────────────────────────────────────────────');
console.log(`Trust WS Hints: ${process.env.SAFETY_TRUST_WS_HINTS ?? 'true'}`);
console.log(`Cache TTL: ${process.env.SAFETY_CACHE_MS ?? 60000} ms`);
console.log(`Interval: ${INTERVAL_MS / 1000}s`);
console.log('─────────────────────────────────────────────\n');

async function testOnce() {
  const roundStart = new Date().toLocaleTimeString();
  console.log(`\n🔁 Round @ ${roundStart}\n`);

  for (const mint of args) {
    const t0 = performance.now();
    try {
      const { score, details } = await checkTokenSafetyDetailed(mint);
      const dt = (performance.now() - t0).toFixed(1);

      const prev = lastState.get(mint);
      const lpPrev = prev?.lp ?? 0;
      const scorePrev = prev?.score ?? 0;
      const lpDelta = (details.approxSol ?? 0) - lpPrev;
      const scoreDelta = score - scorePrev;

      const lpDeltaStr = lpDelta === 0 ? '' : (lpDelta > 0 ? `+${lpDelta.toFixed(4)}` : `${lpDelta.toFixed(4)}`);
      const scoreDeltaStr = scoreDelta === 0 ? '' : (scoreDelta > 0 ? `+${scoreDelta}` : `${scoreDelta}`);

      console.log(`🧩 ${mint}`);
      console.log(`   ↳ Score: ${score} ${scoreDeltaStr}`);
      console.log(`   ↳ LP≈ ${details.approxSol?.toFixed(4)} SOL ${lpDeltaStr}`);
      console.log(`   ↳ Route: ${details.hasRoute ? '✅' : details.hasRoute === false ? '❌' : '⏸️ (skipped)'}`);
      console.log(`   ↳ WS Ready: ${details.wsReady ? '🛰️ yes' : 'no'}`);
      console.log(`   ↳ FreezeAuth: ${details.freezeAuthority}`);
      console.log(`   ↳ MintAuth: ${details.mintAuthority}`);
      console.log(`   ↳ Decimals: ${details.decimals}`);
      console.log(`   ↳ Venue: ${details.venueHint || 'none'}`);
      console.log(`   ↳ Time: ${dt} ms\n`);

      lastState.set(mint, { lp: details.approxSol ?? 0, score });
    } catch (e) {
      console.error(`❌ ${mint} → ${e.message || e}`);
    }
  }

  const cache = safetyCacheStats();
  console.log(`Cache Stats → size=${cache.size} ttlMs=${cache.ttlMs}`);
  console.log('─────────────────────────────────────────────');

  clearSafetyCache(); // reset between rounds
}

(async function loop() {
  await testOnce();
  setInterval(testOnce, INTERVAL_MS).unref();
})();
