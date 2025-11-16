// File: bot/utils/rpcPool.mjs
// Compatibility shim that forwards to rpcRouter.mjs so all RPC health,
// hedging, and broadcasting are centralized (no divergence).
//
// Kept exports (backward compatible):
//   - currentRpcUrl()
//   - reportRpcFailure(url?, reason?)
//   - withRpcHedge(runner, { hedgeDelayMs?, fanout?, commitment? })
//   - rpc.broadcastRawTransaction(vtx, { fanout?, skipPreflight?, maxRetries?, preflightCommitment? })
//   - rpc.getPrimaryConnection(commitmentOrConfig?)
//   - rpc.getScanConnection(commitmentOrConfig?)
//   - rpc.getConnection(commitmentOrConfig?)
//   - listRpcEndpoints()
//   - getWalletBalance(pubkey, { commitment?, timeoutMs? })
//
// Extra passthroughs you might find useful:
//   - rpcStatus(), currentWsUrl(), warmConnections(),
//     rpc.withLatestBlockhashHedge(), rpc.confirmSignatureHedge()

import './env.mjs'; // unified root .env loader

import { PublicKey } from '@solana/web3.js';
import { log as _log } from './logger.mjs';
const log = _log || ((...a) => console.log(...a));

// Import everything under a namespace (no dotted named imports)
import * as rpcNS from './rpcRouter.mjs';

// One-time note so you can see at runtime that the shim is active.
if (!globalThis.__RPC_POOL_SHIM_WARNED__) {
  globalThis.__RPC_POOL_SHIM_WARNED__ = true;
  try {
    log('[rpcPool] shim active → delegating to rpcRouter.mjs', 'RPC');
  } catch { /* noop */ }
}

/* --------------------------- Passthrough exports --------------------------- */

export const currentRpcUrl    = rpcNS.currentRpcUrl;
export const currentWsUrl     = rpcNS.currentWsUrl;
export const reportRpcFailure = rpcNS.reportRpcFailure;
export const withRpcHedge     = rpcNS.withRpcHedge;

export const rpcStatus        = rpcNS.rpcStatus;
export const warmConnections  = rpcNS.warmConnections;

/**
 * Back-compat: expose a `rpc` object with the methods that used to be accessed
 * as `rpc.methodName` from this module.
 */
export const rpc = {
  broadcastRawTransaction : rpcNS.broadcastRawTransaction,
  getPrimaryConnection    : rpcNS.getPrimaryConnection,
  getScanConnection       : rpcNS.getScanConnection,
  getConnection           : rpcNS.getConnection,
  withLatestBlockhashHedge: rpcNS.withLatestBlockhashHedge,
  confirmSignatureHedge   : rpcNS.confirmSignatureHedge,
};

/* ---------------------- Back-compat helper implementations ----------------- */

export function listRpcEndpoints() {
  const now = Date.now();
  const status = rpcNS.rpcStatus?.() || [];
  return status.map((s) => ({
    url: s.url,
    label: '',
    lastLatencyMs: null,
    errorScore: s.failCount ?? 0,
    rateLimitedUntil: now + (s.healthyInMs ?? 0),
    successes: null,
    failures: s.failCount ?? null,
  }));
}

/**
 * Get wallet balance with optional timeout.
 * @param {string|PublicKey} pubkey
 * @param {{commitment?: 'processed'|'confirmed'|'finalized', timeoutMs?: number}} opts
 */
export async function getWalletBalance(
  pubkey,
  { commitment = 'confirmed', timeoutMs = 0 } = {}
) {
  const key = typeof pubkey === 'string' ? new PublicKey(pubkey) : pubkey;

  if (timeoutMs && timeoutMs > 0) {
    // race the hedge call with a timeout
    const timeout = new Promise((_, rej) =>
      setTimeout(() => rej(new Error('RPC_TIMEOUT')), timeoutMs)
    );
    return Promise.race([
      rpcNS.withRpcHedge((conn) => conn.getBalance(key, commitment), { commitment, fanout: 2 }),
      timeout,
    ]);
  }

  return rpcNS.withRpcHedge(
    (conn) => conn.getBalance(key, commitment),
    { commitment, fanout: 2 }
  );
}

/* -------------------------------- Default --------------------------------- */

const defaultExport = {
  currentRpcUrl,
  currentWsUrl,
  reportRpcFailure,
  withRpcHedge,
  rpcStatus,
  warmConnections,
  rpc,
  listRpcEndpoints,
  getWalletBalance,
};

export default defaultExport;
