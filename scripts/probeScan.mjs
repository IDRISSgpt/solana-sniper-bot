// scripts/probeScan.mjs
// Simple probe for rpcRouter scan connection + WS presence
// Full-file replacement — copy / paste this entire file.

import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resolve rpcRouter from the repo root reliably (works even if cwd differs)
const rpcRouterPath = new URL('../bot/utils/rpcRouter.mjs', import.meta.url).pathname;

(async function main() {
  try {
    // dynamic import using file:// URL to avoid Node resolution surprises
    const rpcRouter = await import(new URL('../bot/utils/rpcRouter.mjs', import.meta.url).href);

    // Prefer available helpers; fall back to provided shims
    const getScanConnection = rpcRouter.getScanConnection || rpcRouter.getScanConn || (() => {
      throw new Error('rpcRouter does not export getScanConnection');
    });

    console.log('[probeScan] creating scan connection (this may attach a WS)...');
    const conn = getScanConnection();

    console.log('[probeScan] calling getVersion() to force connection...');
    // call getVersion (may throw if connection not healthy)
    const v = await conn.getVersion();
    console.log('[probeScan] getVersion ->', JSON.stringify(v, null, 2));

    // Many Connection implementations attach websocket state on different properties,
    // check common candidates
    const hasWs = !!(
      conn._rpcWebSocket ||
      conn._rpcWebSocket?.websocket ||
      conn._ws ||
      conn._ws?.websocket ||
      conn._websocket ||
      conn._websocket?.websocket
    );

    console.log('[probeScan] has ws objects:', hasWs);
  } catch (err) {
    console.error('[probeScan] probe failed:', (err && (err.message || String(err))) || err);
    // print a little hint if it's a path/import problem
    if (String(err || '').includes('Cannot find module') || String(err || '').includes('ERR_MODULE_NOT_FOUND')) {
      console.error('[probeScan] Hint: script expects ../bot/utils/rpcRouter.mjs relative to scripts/');
    }
    process.exitCode = 2;
  } finally {
    // allow process to exit cleanly (close sockets etc.)
    setTimeout(() => process.exit(process.exitCode || 0), 250);
  }
})();
