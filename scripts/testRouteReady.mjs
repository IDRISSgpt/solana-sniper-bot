// ──────────────────────────────────────────────────────────────
// Script: testRouteReady.mjs
// Purpose: Quick manual test to verify if a Jupiter route exists
// Usage:   node scripts/testRouteReady.mjs <mintAddress>
// Example: node scripts/testRouteReady.mjs 7xKXvgqLhG7p2CPbmS7VkgCqz8VxFp7YQdEMfn6XRcGz
// ──────────────────────────────────────────────────────────────

import { performance } from 'perf_hooks';
import '../bot/utils/env.mjs';
import { routeIsReady } from '../bot/trading/handleMint.mjs';
import { log } from '../bot/utils/logger.mjs';

const mint = process.argv[2];
if (!mint) {
  console.error('❌ Usage: node scripts/testRouteReady.mjs <mintAddress>');
  process.exit(1);
}

(async () => {
  const t0 = performance.now();
  try {
    log(`🔍 Testing Jupiter route for mint=${mint}`, 'testRouteReady');

    const ok = await routeIsReady(mint, 1e9); // 1 SOL probe
    const t1 = (performance.now() - t0).toFixed(1);

    if (ok) {
      log(`✅ Route exists for ${mint} (checked in ${t1}ms)`, 'testRouteReady');
      console.log(`✅ routeIsReady: true (Jupiter reachable in ${t1}ms)`);
    } else {
      log(`⚠️ No route found for ${mint} (checked in ${t1}ms)`, 'testRouteReady');
      console.log(`⚠️ routeIsReady: false (no route in ${t1}ms)`);
    }
  } catch (e) {
    const t1 = (performance.now() - t0).toFixed(1);
    log(`❌ Error checking route for ${mint}: ${String(e.message || e)} (${t1}ms)`, 'testRouteReady');
    console.error(`❌ routeIsReady error (${t1}ms):`, e);
  }
})();
