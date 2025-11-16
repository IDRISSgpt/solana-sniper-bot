// File: bot/utils/config.mjs
// Centralized config + RPC helpers (back-compat friendly)

import './env.mjs'; // ✅ ensures the root .env is loaded consistently
import * as rpc from './rpcRouter.mjs';

// Commitment (string or passed inside config by callers)
export const COMMITMENT = String(process.env.COMMITMENT || 'confirmed');

// Prefer the first URL from RPC_URLS, else RPC_URL, else empty
export const RPC_URL =
  (
    process.env.RPC_URLS
      ? String(process.env.RPC_URLS)
          .split(/[,\s]+/)
          .map(s => s.trim())
          .filter(Boolean)[0]
      : ''
  ) ||
  (process.env.RPC_URL ? String(process.env.RPC_URL).trim() : '') ||
  '';

// Primary connection (tolerant to rpcRouter’s arg style)
export const connection = (() => {
  try {
    return rpc.getPrimaryConnection({ commitment: COMMITMENT });
  } catch {
    try {
      return rpc.getPrimaryConnection(COMMITMENT);
    } catch {
      try {
        return rpc.getConnection({ commitment: COMMITMENT });
      } catch {
        return rpc.getConnection(COMMITMENT);
      }
    }
  }
})();

/* ---------- Re-exports (preserve names used around the codebase) ---------- */
export const { getConnection, getPrimaryConnection, getScanConnection } = rpc;
export const { currentRpcUrl, reportRpcFailure } = rpc;

// Back-compat: many callers used `withRpc`; map it to the hedged helper.
export const withRpc = rpc.withRpcHedge;
export const { withRpcHedge } = rpc;

// Useful passthroughs (centralize on rpcRouter)
export const {
  rpcStatus,
  currentWsUrl,
  warmConnections,
  broadcastRawTransaction,
  withLatestBlockhashHedge,
  confirmSignatureHedge,
} = rpc;

/* -------------------------------- Default -------------------------------- */
export default {
  COMMITMENT,
  RPC_URL,
  connection,

  // Core getters
  getConnection,
  getPrimaryConnection,
  getScanConnection,

  // Status / info
  currentRpcUrl,
  rpcStatus,
  currentWsUrl,
  warmConnections,

  // Ops
  broadcastRawTransaction,
  withLatestBlockhashHedge,
  confirmSignatureHedge,

  // Back-compat alias
  reportRpcFailure,
  withRpc,          // ← alias to withRpcHedge
  withRpcHedge,
};
