// File: scripts/wsDebug.mjs
// RPC logs inspector for SPL-Token programs (router-backed; no Helius helpers needed).
// Usage: node scripts/wsDebug.mjs
//
// Improvements for Option B:
// - Uses rpcRouter getScanConnection() (so your dedicated SCAN_WS/Syndica is used for WS).
// - Env-driven commitment + strict/loose filter (include MintTo in loose).
// - Optional scope: token-program only (default) or 'all'.
// - Shows both pooled HTTP RPC and active WS endpoint.
// - Graceful unsubscribe on exit.

import dotenv from 'dotenv';
dotenv.config();

import { PublicKey } from '@solana/web3.js';
import {
  getScanConnection,
  currentRpcUrl,
  currentWsUrl,
} from '../bot/utils/rpcRouter.mjs';

/* -------------------------- Config (via env) -------------------------- */

const COMMITMENT = (() => {
  const c = String(
    process.env.WS_DEBUG_COMMITMENT ??
    process.env.MINT_LOGS_COMMITMENT ??
    process.env.RPC_COMMITMENT ??
    'confirmed'
  ).toLowerCase();
  return ['processed', 'confirmed', 'finalized'].includes(c) ? c : 'confirmed';
})();

const LOGS_FILTER = String(process.env.WS_DEBUG_LOGS_FILTER || 'strict').toLowerCase(); // 'strict' | 'loose'
const SCOPE = String(process.env.WS_DEBUG_SCOPE || 'token').toLowerCase();             // 'token' | 'all'
const DISABLE_2022 = String(process.env.WS_DEBUG_DISABLE_2022 ?? 'false') === 'true';

/* ---------------------------- Program IDs ----------------------------- */

const TOKEN_2019 = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const TOKEN_2022 = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');

/* ------------------------------ Helpers ------------------------------- */

function looksMinty(logs) {
  const s = (Array.isArray(logs) ? logs.join(' ') : String(logs || ''));
  const hasInit =
    /Instruction:\s*InitializeMint2?|InitializeMint2?/.test(s) ||
    /Instruction:\s*InitializeImmutableOwner|InitializeImmutableOwner/.test(s);
  const hasMintTo = /Instruction:\s*MintTo|MintTo/.test(s);
  if (LOGS_FILTER === 'loose') return hasInit || hasMintTo;
  return hasInit; // strict
}

const onFrame =
  (label) =>
  ({ signature, err, logs } = {}) => {
    if (!Array.isArray(logs)) return;
    if (err) {
      console.log(`[wsDebug] ${label} err for ${signature}:`, err);
      return;
    }
    if (looksMinty(logs)) {
      console.log(`\n[wsDebug] 🚀 ${label} mint-ish | sig=${signature}\n  ${logs.join('\n  ')}\n`);
    } else {
      // Uncomment if you want to see all frames:
      // console.log(`[wsDebug] ℹ️ ${label} non-mint logs (skipped)`);
    }
  };

/* ----------------------------- Main Flow ------------------------------ */

(async () => {
  const connection = getScanConnection(COMMITMENT);

  // Boot info
  const httpEp = currentRpcUrl();
  const wsEpGuess =
    (process.env.SCAN_RPC_URL || '').trim() ||
    (process.env.RPC_WS_URLS || '').split(',')[0]?.trim() ||
    (process.env.RPC_WS_URL || '').trim() ||
    '';
  console.log(`[wsDebug] HTTP=${httpEp || '(unknown)'} | WS(env)=${wsEpGuess || '(n/a)'} | commitment=${COMMITMENT} | filter=${LOGS_FILTER} | scope=${SCOPE}`);

  // Try to surface the live WS endpoint (best-effort)
  setTimeout(() => {
    const live =
      currentWsUrl() ||
      connection?._rpcWebSocketEndpoint ||
      connection?._rpcWebSocket?._endpoint ||
      connection?._rpcWsEndpoint ||
      connection?._wsEndpoint || '';
    if (live) console.log(`[wsDebug] WS(live)=${live}`);
  }, 400);

  // WS lifecycle logs (best-effort)
  try {
    connection._rpcWebSocket?.on?.('open',  () => console.log('[wsDebug] WS open'));
    connection._rpcWebSocket?.on?.('close', (c) => console.warn('[wsDebug] WS close', c));
    connection._rpcWebSocket?.on?.('error', (e) => console.warn('[wsDebug] WS error', e?.message || e));
  } catch {}

  let subs = [];

  if (SCOPE === 'all') {
    const id = await connection.onLogs('all', onFrame('all'), COMMITMENT);
    subs.push({ label: 'all', id });
    console.log(`[wsDebug] 📡 Subscribed: all#${id}`);
  } else {
    const id2019 = await connection.onLogs(TOKEN_2019, onFrame('token-2019'), COMMITMENT);
    subs.push({ label: 'token-2019', id: id2019 });
    console.log(`[wsDebug] 📡 Subscribed: token-2019#${id2019}`);

    if (!DISABLE_2022) {
      const id2022 = await connection.onLogs(TOKEN_2022, onFrame('token-2022'), COMMITMENT);
      subs.push({ label: 'token-2022', id: id2022 });
      console.log(`[wsDebug] 📡 Subscribed: token-2022#${id2022}`);
    } else {
      console.log('[wsDebug] ℹ️ TOKEN_2022 subscription disabled via WS_DEBUG_DISABLE_2022=true');
    }
  }

  console.log('[wsDebug] Press Ctrl+C to exit.');

  const cleanup = async () => {
    try {
      for (const s of subs) {
        try { await connection.removeOnLogsListener(s.id); } catch {}
      }
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
})();
