// Compatibility shim for legacy imports.
// Routes bundle + broadcast calls to engineClient / jitoBroadcast,
// and falls back to hedged RPC if Jito isn't available.

import './env.mjs';
import { submitBundleRpc as _submitBundleRpc } from './engineClient.mjs';
import * as rpc from './rpcRouter.mjs';
import { log } from './logger.mjs';

function _commitmentOrEnv(commitment) {
  return String(commitment || process.env.RPC_COMMITMENT || process.env.COMMITMENT || 'confirmed');
}

export function getConfig() {
  const baseUrl = String(process.env.JITO_ENGINE_BASE_URL || '').replace(/\/+$/, '');
  const path    = process.env.JITO_ENGINE_BUNDLES_PATH || '/api/v1/bundles';

  // Single source of truth for auth header value (x-jito-auth)
  const auth = process.env.JITO_ENGINE_AUTH ||
               process.env.JITO_ENGINE_UUID ||
               process.env.JITO_ENGINE_API_KEY ||
               '';

  return {
    baseUrl,
    path,
    engineUrl: baseUrl ? `${baseUrl}${path}` : '',
    // Keep legacy "apiKey" field for older callers; both resolve to x-jito-auth upstream.
    apiKey: auth,
    auth,
    maxRps: Math.max(1, Number(process.env.JITO_ENGINE_MAX_RPS || 5)),
    timeoutMs: Math.max(1000, Number(process.env.JITO_ENGINE_TIMEOUT_MS || 5000)),
  };
}

export async function submitBundleRpc(transactionsBase64 = [], opts = {}) {
  // Pass through untouched — engineClient handles retries, rate limits, and JSON-RPC quirks.
  return _submitBundleRpc(transactionsBase64, opts);
}

// Legacy alias names some codebases used:
export const sendBundle      = submitBundleRpc;
export const broadcastBundle = submitBundleRpc;
export const bundle          = submitBundleRpc;

/**
 * Broadcast a VersionedTransaction via Jito if available, else hedge via RPC.
 * Always returns a normalized shape:
 *   - on success: { ok: true, sig, via, feeLamports?: number|null }
 *   - on failure: { ok: false, reason, via?: string, sig?: string }
 */
export async function sendVtxWithJito(vtx, { commitment = 'confirmed' } = {}) {
  const cm = _commitmentOrEnv(commitment);

  // Prefer the dedicated broadcaster if present
  try {
    const mod = await import('./jitoBroadcast.mjs'); // optional module
    const fn = mod?.sendVtxWithJito || mod?.default?.sendVtxWithJito;
    if (typeof fn === 'function') {
      const r = await fn(vtx, { commitment: cm });
      if (r && r.sig) {
        return { ok: true, sig: r.sig, via: r.via || 'jito', feeLamports: r.feeLamports ?? null };
      }
      return { ok: false, reason: r?.reason || 'BROADCAST_FAILED', via: r?.via || 'jito', sig: r?.sig };
    }
  } catch {
    // Module missing or errored — fall through to RPC hedge
  }

  // RPC fallback (hedged broadcast + confirm)
  try {
    const sig = await rpc.broadcastRawTransaction(vtx, {
      commitment: cm,
      skipPreflight: false,
      fanout: Math.max(1, Number(process.env.RPC_BROADCAST_FANOUT || 2)),
      maxRetries: 3,
    });

    // Best-effort confirm (non-throwing)
    try { await rpc.confirmSignatureHedge?.(sig, cm); } catch {}

    // Best-effort fee lookup (parity with jitoBroadcast)
    let feeLamports = null;
    try {
      const conn = rpc.getConnection(cm);
      const info = await conn.getTransaction(sig, { commitment: cm, maxSupportedTransactionVersion: 0 });
      feeLamports = info?.meta?.fee ?? null;
    } catch {}

    if (rpc.emitDoctorTelemetry) {
  rpc.emitDoctorTelemetry({
    type: 'jito_fallback',
    sig,
    via: 'rpc-fallback',
    commitment: cm,
    ts: Date.now()
  });
}

    log(`[jitoClient shim] sent via RPC fallback: https://solscan.io/tx/${sig}`, 'JITO');
    return { ok: true, sig, via: 'rpc-fallback', feeLamports };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) || 'RPC_FALLBACK_FAILED', via: 'rpc-fallback' };
  }
}

export default {
  getConfig,
  submitBundleRpc,
  sendBundle,
  broadcastBundle,
  bundle,
  sendVtxWithJito,
};
