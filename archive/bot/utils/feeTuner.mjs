// File: bot/utils/feeTuner.mjs
// Adaptive priority-fee + CU-limit helper with smart fallbacks & tiny cache.
//
// ✅ What’s new / patched:
// - Honors static env overrides (FEE_STATIC_MICRO_LAMPORTS | JUP_CU_PRICE_ULO | JUP_PRIORITY_FEE_MICROLAMPORTS)
//   to *force* a specific compute-unit price (µ-lamports) and skip RPC probes.
// - Safer percentile pick with clamps + NaN guards, and wider env alias coverage.
// - Tries official `getRecentPrioritizationFees`, then private `_rpcRequest('getRecentPrioritizationFees')`,
//   then `_rpcRequest('getPriorityFeeEstimate')` (Jito/Helius flavor).
// - 15s micro-cache (configurable) with helpers to inspect/clear/set.
// - Returns build helpers that either mutate a `Transaction` via `.add(...)` or hand back ixs.
// - Soft CU ceiling & sane lower bound; all numbers are properly clamped/rounded.
// - Non-throwing internals: RPC fallbacks are best-effort; you still get a usable value.
//
// Exports:
//   choosePriorityFeeMicrolamports(connection, [accounts])
//   buildComputeBudgetIxs(connection, opts?)           -> { microLamports, cuLimit, ixs, source }
//   addComputeBudgetIxns(connection, txOrNull, opts?)  -> { microLamports, cuLimit, source, ixs? }
//   getCachedPriorityFee() -> { microLamports|null, source, ageMs }
//   clearPriorityFeeCache()
//   setPriorityFeeCache(microLamports, source='manual')
//
// Env knobs (aliases supported):
//   CU_LIMIT=600000                    # default CU limit when not provided
//   FEE_TARGET_PCTL=0.60               # percentile of recent fees to pick (0..1)
//   MIN_MICRO_LAMPORTS=1               # lower clamp for µ-lamports
//   MAX_MICRO_LAMPORTS=50000           # upper clamp for µ-lamports
//   FEE_CACHE_MS=15000                 # cache TTL
//   SOFT_MAX_CU_LIMIT=1400000          # soft ceiling for CU limit
//   FEE_STATIC_MICRO_LAMPORTS=...      # FORCE a fixed µ-lamports (skips RPC probes)
//   JUP_CU_PRICE_ULO=...               # alias (same as above)
//   JUP_PRIORITY_FEE_MICROLAMPORTS=... # alias (same as above)

import { ComputeBudgetProgram, TransactionInstruction } from '@solana/web3.js';

/* ----------------------------- env + overrides ---------------------------- */
const envNum = (k, def) => (Number.isFinite(Number(process.env[k])) ? Number(process.env[k]) : def);
const ovNum  = (k, def) => {
  const v = globalThis?.strategyOverrides?.[k];
  return Number.isFinite(v) ? Number(v) : def;
};

// CU limit + fee selection
const DEFAULT_CU_LIMIT = ovNum('CU_LIMIT', envNum('CU_LIMIT', 600_000));
const TARGET_PCTL      = clamp01(ovNum('FEE_TARGET_PCTL', num01('FEE_TARGET_PCTL', 0.60)));
const MIN_MICROS       = ovNum('MIN_MICRO_LAMPORTS', envNum('MIN_MICRO_LAMPORTS', 1));
const MAX_MICROS       = ovNum('MAX_MICRO_LAMPORTS', envNum('MAX_MICRO_LAMPORTS', 50_000));
const CACHE_MS         = ovNum('FEE_CACHE_MS', envNum('FEE_CACHE_MS', 15_000));
const SOFT_MAX_CU      = ovNum('SOFT_MAX_CU_LIMIT', envNum('SOFT_MAX_CU_LIMIT', 1_400_000));

// Static override (takes precedence if present)
const STATIC_ENV_MICRO =
  firstFinite(
    envNum('FEE_STATIC_MICRO_LAMPORTS'),
    envNum('JUP_CU_PRICE_ULO'),
    envNum('JUP_PRIORITY_FEE_MICROLAMPORTS'),
    NaN
  );

/* --------------------------------- utils ---------------------------------- */
function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }
function clamp01(n) { return clamp(Number(n) || 0, 0, 1); }
function num01(k, def) {
  const v = Number(process.env[k]);
  return Number.isFinite(v) ? clamp01(v) : def;
}
function firstFinite(...vals) {
  for (const v of vals) if (Number.isFinite(v)) return v;
  return NaN;
}

/* --------------------------------- cache ---------------------------------- */
let _cache = {
  ts: 0,
  micro: null,
  source: 'none',
};
function cacheValid() { return (Date.now() - _cache.ts) <= CACHE_MS; }
export function getCachedPriorityFee() {
  return { microLamports: _cache.micro, source: _cache.source, ageMs: Date.now() - _cache.ts };
}
export function clearPriorityFeeCache() { _cache = { ts: 0, micro: null, source: 'none' }; }
export function setPriorityFeeCache(microLamports, source = 'manual') {
  if (!Number.isFinite(microLamports)) return;
  _cache = { ts: Date.now(), micro: Math.max(0, Math.floor(microLamports)), source };
}

/* --------------------------- percentile selection ------------------------- */
function pickPercentile(arr, p = 0.6) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const s = arr.map(Number).filter(Number.isFinite).sort((a,b) => a - b);
  if (s.length === 0) return null;
  const i = clamp(Math.floor(clamp01(p) * (s.length - 1)), 0, s.length - 1);
  return s[i];
}

/* -------------------------- RPC fee fetchers ------------------------------ */
async function rpc_getRecentFees(connection, accounts = []) {
  // 1) Official web3 method (if available in this version)
  try {
    if (typeof connection.getRecentPrioritizationFees === 'function') {
      const params = accounts.length ? [{ accountKeys: accounts }] : [{}];
      const r = await connection.getRecentPrioritizationFees(...params);
      const fees = Array.isArray(r)
        ? r.map(x => Number(x?.prioritizationFee)).filter(Number.isFinite)
        : [];
      if (fees.length) return { fees, source: 'getRecentPrioritizationFees' };
    }
  } catch { /* soft */ }

  // 2) Private RPC route used by most providers
  try {
    const args = accounts.length ? [{ accountKeys: accounts }] : [{}];
    const res = await connection._rpcRequest?.('getRecentPrioritizationFees', args);
    const fees = res?.result?.map(r => Number(r?.prioritizationFee)).filter(Number.isFinite) ?? [];
    if (fees.length) return { fees, source: 'rpc:getRecentPrioritizationFees' };
  } catch { /* soft */ }

  // 3) Provider-specific estimator (e.g., Jito/Helius)
  try {
    const res2 = await connection._rpcRequest?.('getPriorityFeeEstimate', [{}]);
    const est = Number(res2?.result?.priorityFeeEstimate);
    if (Number.isFinite(est) && est > 0) return { fees: [est], source: 'rpc:getPriorityFeeEstimate' };
  } catch { /* soft */ }

  return { fees: [], source: 'none' };
}

// Default key set: common programs yield representative fees
const DEFAULT_ACCOUNTS = [
  '11111111111111111111111111111111',                 // System
  'ComputeBudget111111111111111111111111111111',      // Compute Budget
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',      // SPL Token-2019
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',      // SPL Token-2022
];

/* ------------------------------ public API -------------------------------- */
/**
 * Decide a compute-unit price in microLamports using recent on-chain observations.
 * - Respects a static env override when present (no RPC).
 * - Uses a small cache to avoid hammering the RPC.
 * - Percentile is clamped to [0,1].
 */
export async function choosePriorityFeeMicrolamports(connection, accounts = DEFAULT_ACCOUNTS) {
  // Static override wins
  if (Number.isFinite(STATIC_ENV_MICRO)) {
    setPriorityFeeCache(Math.floor(STATIC_ENV_MICRO), 'env:static');
    return _cache.micro;
  }

  // Cache (hot)
  if (cacheValid() && Number.isFinite(_cache.micro)) return _cache.micro;

  // Probe recent fees
  const { fees, source } = await rpc_getRecentFees(connection, accounts);
  const p = pickPercentile(fees, TARGET_PCTL);
  const micro = Math.floor(
    clamp(Number.isFinite(p) ? p : MIN_MICROS, MIN_MICROS, MAX_MICROS)
  );

  _cache = { ts: Date.now(), micro, source };
  return micro;
}

/**
 * Build compute budget instructions without mutating a transaction.
 * Returns { microLamports, cuLimit, ixs, source }
 */
export async function buildComputeBudgetIxs(
  connection,
  { cuLimit = DEFAULT_CU_LIMIT, microLamports } = {}
) {
  const price = Math.floor(
    Number.isFinite(microLamports)
      ? microLamports
      : await choosePriorityFeeMicrolamports(connection)
  );
  const cu = clamp(Math.floor(cuLimit), 200_000, SOFT_MAX_CU);
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: cu }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }),
  ];
  return { microLamports: price, cuLimit: cu, ixs, source: _cache.source };
}

/**
 * Add (or return) Compute Budget instructions for a transaction.
 * If `tx` has an `.add()` method, we append; otherwise we return the ixs.
 *
 * Example:
 *   // mutate a Transaction
 *   await addComputeBudgetIxns(conn, tx, { cuLimit: 800_000 });
 *
 *   // just get the ixs (e.g., to include in a v0 message)
 *   const { ixs } = await addComputeBudgetIxns(conn, null, { microLamports: 25_000 });
 */
export async function addComputeBudgetIxns(connection, tx, opts = {}) {
  const res = await buildComputeBudgetIxs(connection, opts);

  if (tx && typeof tx.add === 'function') {
    for (const ix of res.ixs) {
      // Guard: accept TransactionInstruction or instruction-like objects
      if (ix instanceof TransactionInstruction) tx.add(ix);
      else if (ix && typeof ix === 'object' && 'programId' in ix) tx.add(ix);
    }
    return { microLamports: res.microLamports, cuLimit: res.cuLimit, source: res.source };
  }

  // No tx passed (or it can't be mutated): return ixs as well
  return res;
}
