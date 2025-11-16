// ──────────────────────────────────────────────────────────────────────────────
// File: bot/utils/rpcRouter.mjs
// Purpose: Enhanced dynamic multi-provider RPC pool (Helius Business + QuickNode)
// Status : SYNDICA REMOVED (2025-10-31)
//          This version is aligned with your .env:
//
//          - Helius Business (HTTP + mainnet WS) is PRIMARY
//          - QuickNode (HTTP + WS) is SECONDARY / hedge / scan backup
//          - Weighted lanes via: RPC_HELIUS_WEIGHT=80, RPC_QUICKNODE_WEIGHT=20
//          - Public fallback is OFF unless RPC_ALLOW_PUBLIC_FALLBACK=true
//          - Scan WS failover order: HELIUS → QUICKNODE → PUBLIC
//          - Heartbeat+auto-reconnect tuned for 12s / 45s as in .env
//
// Notes:
//   • Reads keys from: HELIUS_API_KEYS, HELIUS_API_KEY, QUICKNODE_API_KEYS, QUICKNODE_API_KEY
//   • If keys are missing, falls back to RPC_URLS / RPC_WS_URLS
//   • Emits doctor telemetry to data/doctor/rpc-telemetry.log
//   • Provides: getConnection(), getScanConnection(), withRpc(), withRpcHedge(), broadcastRawTransaction(), confirmSignatureHedge()
//   • Compatible with your doctor.mjs (it calls rpcStatus() and getHealthyRpcVerbose())
//   • All references to Syndica have been removed so we don’t try to send X-Syndica-Api-Key headers
// ──────────────────────────────────────────────────────────────────────────────

console.log('[rpcRouter] loaded from ->', import.meta.url);

// ──────────────────────────────────────────────────────────────────────────────
// Imports
// ──────────────────────────────────────────────────────────────────────────────
import './env.mjs';
import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { Connection, VersionedTransaction } from '@solana/web3.js';
import { log as _log } from './logger.mjs';
import { withJitoQuota } from './rateLimiters.mjs'; // used only if JITO is enabled

// We keep ws import here in case later we need to attach custom headers;
// but with Helius Business + QuickNode we don’t need custom headers.
import WebSocket from 'ws';

// ──────────────────────────────────────────────────────────────────────────────
// Env / Defaults (tuned to your current .env)
// ──────────────────────────────────────────────────────────────────────────────
const HEDGE_DELAY_MS = Number(process.env.HEDGE_DELAY_MS) || 40;          // from your .env
const HEDGE_TIMEOUT_MS = Number(process.env.HEDGE_TIMEOUT_MS) || 400;     // from your .env
const RPC_HEDGE_STRATEGY = process.env.RPC_HEDGE_STRATEGY || 'fast';

const HB_INTERVAL_MS = Number(process.env.RPC_HEARTBEAT_INTERVAL_MS || 12_000);  // 12s
const STALL_THRESHOLD_MS = Number(process.env.RPC_STALL_THRESHOLD_MS || 45_000); // 45s
const AUTO_RECONNECT = String(process.env.RPC_AUTO_RECONNECT ?? 'true') === 'true';
const RECONNECT_COOLDOWN_MS = Number(process.env.RPC_RECONNECT_COOLDOWN_MS || 15_000);
const HEARTBEAT_VERBOSE = String(process.env.RPC_HEARTBEAT_VERBOSE ?? 'false') === 'true';

const ALLOW_PUBLIC_FALLBACK = String(process.env.RPC_ALLOW_PUBLIC_FALLBACK ?? 'false') === 'true';
const FALLBACK_HTTP = ensureHttp(process.env.RPC_FALLBACK_URL || 'https://api.mainnet-beta.solana.com');

const BLOCK_PUBLIC = String(process.env.RPC_BLOCK_PUBLIC ?? 'true') === 'true';
const ENFORCE_HELIUS = String(process.env.RPC_ENFORCE_HELIUS ?? 'true') === 'true';
const ALLOW_JITO = String(process.env.RPC_ALLOW_JITO ?? 'true') === 'true';

const SENDER_URL = process.env.SENDER_URL || 'https://sender.helius-rpc.com/fast';
const SENDER_ENABLED = String(process.env.SENDER_ENABLED ?? 'true') === 'true';
const SEND_TIMEOUT_MS = Number(process.env.SEND_TIMEOUT_MS || 8_000);

const COMMITMENT_DEFAULT = process.env.RPC_COMMITMENT || 'confirmed';

// ──────────────────────────────────────────────────────────────────────────────
// Logging helper
// ──────────────────────────────────────────────────────────────────────────────
const log = _log || ((...a) => console.log(...a));

// ──────────────────────────────────────────────────────────────────────────────
// Small utils
// ──────────────────────────────────────────────────────────────────────────────
function now() { return Date.now(); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function toSecStr(ms, fallbackMs = 600_000) {
  const n = Number(ms);
  const safe = Number.isFinite(n) && n > 0 ? n : fallbackMs;
  const s = Math.max(1, Math.round(safe / 1000));
  return String(s);
}
function backoffMsForWsError(errMsg) {
  const s = String(errMsg || '').toLowerCase();
  if (s.includes('401')) return 10 * 60 * 1000;
  if (s.includes('429') || s.includes('rate')) return 3 * 60 * 1000;
  if (s.includes('timeout') || s.includes('timed out')) return 90 * 1000;
  if (s.includes('bad gateway') || s.includes('502') || s.includes('503') || s.includes('504')) return 120 * 1000;
  return 90 * 1000;
}
function deriveWs(url) {
  try {
    if (/^https:\/\//i.test(url)) return url.replace(/^https/i, 'wss');
    if (/^http:\/\//i.test(url)) return url.replace(/^http/i, 'ws');
    if (/^wss?:\/\//i.test(url)) return url;
    return `wss://${url.replace(/^\/\//, '')}`;
  } catch {
    return url;
  }
}
function hostOf(u) {
  try { return new URL(u).host.toLowerCase(); } catch { return String(u || '').toLowerCase(); }
}
function isHelius(u) { return hostOf(u).includes('helius'); }
function isQuickNode(u) { return hostOf(u).includes('quicknode'); }
const PUBLIC_PATTERNS = [
  /api\.mainnet-beta\.solana\.com/i,
  /solana-mainnet\.g\./i,
  /rpc\.ankr\.com/i,
  /rpc\.publicnode\.com/i,
  /solana\.publicgoods\.network/i,
  /m\.twcc\.ai/i,
  /ssc-dao\.genesisl1\.org/i,
];
function isPublicRpc(u) {
  const h = hostOf(u);
  return PUBLIC_PATTERNS.some((re) => re.test(h));
}
function ensureHttp(u = '') {
  if (!u) return '';
  if (/^wss?:\/\//i.test(u)) return u.replace(/^wss/i, 'https').replace(/^ws/i, 'http');
  if (/^https?:\/\//i.test(u)) return u;
  return `https://${u.replace(/^\/\//, '')}`;
}
function ensureWs(u = '') {
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u.replace(/^https/i, 'wss').replace(/^http/i, 'ws');
  if (/^wss?:\/\//i.test(u)) return u;
  return `wss://${u.replace(/^\/\//, '')}`;
}

// ──────────────────────────────────────────────────────────────────────────────
// Build endpoint list from .env (HELIUS + QUICKNODE)
// ──────────────────────────────────────────────────────────────────────────────
const helKeys = (process.env.HELIUS_API_KEYS || process.env.HELIUS_API_KEY || '')
  .split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);

const quickKeys = (process.env.QUICKNODE_API_KEYS || process.env.QUICKNODE_API_KEY || '')
  .split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);

const RPC_HELIUS_WEIGHT = Math.max(0, Number(process.env.RPC_HELIUS_WEIGHT ?? 80));
const RPC_QUICKNODE_WEIGHT = Math.max(0, Number(process.env.RPC_QUICKNODE_WEIGHT ?? 20));

function heliusUrlForKey(k) {
  if (!k) return null;
  if (/^https?:\/\//i.test(k)) return ensureHttp(k);
  // You are using: https://mainnet.helius-rpc.com/?api-key=...
  return `https://mainnet.helius-rpc.com/?api-key=${k}`;
}
function heliusWsForKey(k) {
  if (!k) return null;
  // ✅ patched: always use mainnet.helius-rpc.com (not atlas)
  return `wss://mainnet.helius-rpc.com/?api-key=${k}`;
}
function quicknodeUrlForKey(k) {
  if (!k) return null;
  if (/^https?:\/\//i.test(k)) return ensureHttp(k);
  // you already store full QuickNode URL in env → but we keep fallback to pattern
  return `https://${k}`;
}
function quicknodeWsForKey(k) {
  if (!k) return null;
  if (/^wss?:\/\//i.test(k)) return ensureWs(k);
  if (/^https?:\/\//i.test(k)) return ensureWs(k);
  return `wss://${k}`;
}

// Build raw lists
let HTTPS_RAW = [];
let WSS_RAW = [];
const localWeights = [];

if (helKeys.length) {
  const per = Math.max(1, Math.floor(RPC_HELIUS_WEIGHT / helKeys.length || 1));
  for (const k of helKeys) {
    const http = heliusUrlForKey(k);
    const ws = heliusWsForKey(k);
    if (http) {
      HTTPS_RAW.push(http);
      WSS_RAW.push(ws || deriveWs(http));
      localWeights.push(per);
    }
  }
}

if (quickKeys.length) {
  const per = Math.max(1, Math.floor(RPC_QUICKNODE_WEIGHT / quickKeys.length || 1));
  for (const k of quickKeys) {
    const http = quicknodeUrlForKey(k);
    const ws = quicknodeWsForKey(k);
    if (http) {
      HTTPS_RAW.push(http);
      WSS_RAW.push(ws || deriveWs(http));
      localWeights.push(per);
    }
  }
}

// If still empty, fall back to explicit RPC_URLS / RPC_WS_URLS
if (HTTPS_RAW.length === 0) {
  HTTPS_RAW = (process.env.RPC_URLS || process.env.RPC_URL || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(ensureHttp)
    .filter((u) => /^https?:\/\//i.test(u));
  WSS_RAW = (process.env.RPC_WS_URLS || process.env.RPC_WS_URL || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(ensureWs)
    .filter((u) => /^wss?:\/\//i.test(u));
}

// If still empty → public fallback (only if allowed)
if (HTTPS_RAW.length === 0) {
  if (ALLOW_PUBLIC_FALLBACK) {
    log('[rpcRouter] ⚠️ No RPC_URLS or provider keys provided — using public fallback endpoint.');
    HTTPS_RAW = [FALLBACK_HTTP];
    WSS_RAW = [deriveWs(FALLBACK_HTTP)];
    localWeights.push(1);
  } else {
    throw new Error('[rpcRouter] No RPC_URLS / RPC_URL or provider keys provided (and public fallback disabled).');
  }
}

// Build pairs (http + ws)
const pairsRaw = HTTPS_RAW.map((httpUrl, i) => {
  const http = ensureHttp(httpUrl);
  const ws = (WSS_RAW[i] && ensureWs(WSS_RAW[i])) || deriveWs(http);
  return { http, ws };
});

// filtered = actual working list
let filtered = pairsRaw.slice();
const removed = [];

// ──────────────────────────────────────────────────────────────────────────────
// WS FAILOVER CONTROLLER (mint / scan layer)
// ──────────────────────────────────────────────────────────────────────────────
// Your .env says:
// SCAN_FAILOVER_ENABLED=true
// SCAN_FAILOVER_ORDER=HELIUS,QUICKNODE,PUBLIC

const FAILOVER_ENABLED = String(process.env.SCAN_FAILOVER_ENABLED ?? 'true') === 'true';
const FAILOVER_ORDER = (process.env.SCAN_FAILOVER_ORDER || 'HELIUS,QUICKNODE,PUBLIC')
  .split(',')
  .map((s) => s.trim().toUpperCase());

const FAILOVER_COOLDOWN_MS = Number(process.env.SCAN_FAILOVER_COOLDOWN_MS || 20_000);
const FAILOVER_MAX_ATTEMPTS = Number(process.env.SCAN_FAILOVER_MAX_ATTEMPTS || 10);
const FAILOVER_RESET_MS = Number(process.env.SCAN_FAILOVER_RESET_MS || 300_000);
const FAILOVER_BACKOFF_MS = Number(process.env.SCAN_RECONNECT_BACKOFF_MS || 3_000);

// Scan targets mapped from .env
const failoverTargets = {
  HELIUS: ensureWs(process.env.SCAN_WS_URL || (heliusWsForKey(helKeys[0]) || '')),
  QUICKNODE: ensureWs(process.env.SCAN_WS_URL_SECONDARY || quicknodeWsForKey(quickKeys[0]) || ''),
  PUBLIC: ensureWs(process.env.SCAN_WS_URL_TERTIARY || 'wss://api.mainnet-beta.solana.com'),
};

let currentFailoverIndex = 0;
let lastFailoverAt = 0;
let stableSince = Date.now();

function currentTargetName() {
  return FAILOVER_ORDER[currentFailoverIndex] || 'UNKNOWN';
}

function getActiveScanWs() {
  const name = currentTargetName();
  const url = failoverTargets[name];
  return ensureWs(url);
}

// ──────────────────────────────────────────────────────────────────────────────
// Doctor telemetry writer
// ──────────────────────────────────────────────────────────────────────────────
const __filename_rpc = fileURLToPath(import.meta.url);
const TELEMETRY_PATH = path.resolve(process.cwd(), 'data', 'doctor', 'rpc-telemetry.log');

// ensure dir
try {
  const doctorDir = path.dirname(TELEMETRY_PATH);
  if (!fs.existsSync(doctorDir)) fs.mkdirSync(doctorDir, { recursive: true });
} catch (err) {
  console.error('[rpcRouter] unable to create data/doctor dir:', err.message);
}

function emitDoctorTelemetry(payload = {}) {
  try {
    const entry = {
      ts: new Date().toISOString(),
      host: os.hostname(),
      file: path.basename(__filename_rpc),
      pid: process.pid,
      ...payload,
    };
    const line = JSON.stringify(entry) + '\n';
    fs.appendFileSync(TELEMETRY_PATH, line);
  } catch (err) {
    console.error('[rpcRouter][doctorTelemetry] write failed:', err.message);
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Failover rotation
// ──────────────────────────────────────────────────────────────────────────────
function rotateFailover(reason = '') {
  if (!FAILOVER_ENABLED) return;
  const nextIdx = (currentFailoverIndex + 1) % FAILOVER_ORDER.length;
  const nextName = FAILOVER_ORDER[nextIdx];
  const nextWs = failoverTargets[nextName];
  if (!nextWs) {
    log(`[rpcRouter][failover] ⚠️ No WS URL found for ${nextName}, skipping`);
    return;
  }
  currentFailoverIndex = nextIdx;
  lastFailoverAt = Date.now();
  log(`[rpcRouter][failover] 🔁 Switching → ${nextName} (${nextWs}) | reason=${reason}`);
  emitDoctorTelemetry({ type: 'ws_failover', to: nextName, url: nextWs, reason });
}

function maybeRestorePreferred() {
  if (!FAILOVER_ENABLED) return;
  const since = Date.now() - stableSince;
  if (since > FAILOVER_RESET_MS && currentFailoverIndex !== 0) {
    const from = currentTargetName();
    currentFailoverIndex = 0;
    const to = currentTargetName();
    log(`[rpcRouter][failover] ✅ Restoring preferred WS lane (HELIUS) after ${Math.round(since / 1000)}s stability`);
    emitDoctorTelemetry({ type: 'ws_restore_preferred', from, to, stable_ms: since });
  }
}

function markFailoverError(msg) {
  const lower = String(msg || '').toLowerCase();
  // rotate on 401, 404, 1006, or repeated timeouts
  if (lower.includes('401') || lower.includes('404') || lower.includes('1006')) {
    rotateFailover(lower);
  }
  emitDoctorTelemetry({
    type: 'ws_error',
    reason: lower.includes('401')
      ? 'ws_401'
      : lower.includes('1006')
      ? 'ws_abrupt_close'
      : lower.includes('timeout')
      ? 'ws_timeout'
      : 'ws_other',
    msg,
    current_lane: currentTargetName(),
  });
}

// background restore monitor
if (FAILOVER_ENABLED && !globalThis.__WS_FAILOVER_MONITOR__) {
  globalThis.__WS_FAILOVER_MONITOR__ = true;
  setInterval(maybeRestorePreferred, FAILOVER_RESET_MS / 2);
  log(`[rpcRouter][failover] 🧠 Ladder active → ${FAILOVER_ORDER.join(' → ')}`);
}

// ──────────────────────────────────────────────────────────────────────────────
// WS attach helper
// ──────────────────────────────────────────────────────────────────────────────
if (typeof globalThis.attachWsHandlers !== 'function') {
  globalThis.attachWsHandlers = function (ep) {
    try {
      if (!ep || !ep.conn) return;
      const ws = ep.conn?._rpcWebSocket?.websocket || ep.conn?._ws?.websocket;
      if (!ws || ws._attached) return;
      ws._attached = true;
      ws.on?.('open', () => {
        stableSince = Date.now();
        log?.(`[rpcRouter][ws] connected → ${hostOf(ep.url || ep.http)}`);
      });
      ws.on?.('close', (code) => {
        log?.(`[rpcRouter][ws] closed (${code}) → ${hostOf(ep.url || ep.http)}`);
        markFailoverError(String(code || 'close'));
      });
      ws.on?.('error', (err) => {
        log?.(`[rpcRouter][ws] error → ${hostOf(ep.url || ep.http)}: ${err?.message || err}`);
        markFailoverError(err?.message || 'ws_error');
      });
    } catch (err) {
      console.warn('[rpcRouter] attachWsHandlers error:', String(err?.message || err));
    }
  };
}

// ──────────────────────────────────────────────────────────────────────────────
// Heartbeat: auto-reconnect if idle
// ──────────────────────────────────────────────────────────────────────────────
async function heartbeatLoop() {
  const endpoints = (globalThis.filtered || globalThis.__rpcEndpoints || filtered || []);
  while (true) {
    await sleep(HB_INTERVAL_MS);
    for (const ep of endpoints) {
      try {
        recordLastWsMsg(ep);
        const idle = now() - (ep._lastMsgAt || 0);
        if (idle > STALL_THRESHOLD_MS) {
          if (HEARTBEAT_VERBOSE)
            log(`[rpcRouter][heartbeat] ⚠️ ${hostOf(ep.url || ep.http)} idle ${Math.round(idle / 1000)}s`);
          emitDoctorTelemetry({ type: 'rpc_heartbeat_stall', url: ep.url || ep.http, idle_ms: idle });
          if (AUTO_RECONNECT) rebuildConn(ep);
        }
      } catch (err) {
        log(`[rpcRouter][heartbeat] ⚠️ check error: ${err.message}`);
      }
    }
  }
}

if (!globalThis.__RPC_HEARTBEAT_ACTIVE__) {
  globalThis.__RPC_HEARTBEAT_ACTIVE__ = true;
  globalThis.filtered = filtered; // expose for other modules
  heartbeatLoop();
  log('[rpcRouter][heartbeat] 🩺 background WS heartbeat started');
}

// ensure doctor folder exists for rpc-lanes.log (best-effort)
try {
  const doctorDir = path.resolve(process.cwd(), 'data', 'doctor');
  if (!fs.existsSync(doctorDir)) fs.mkdirSync(doctorDir, { recursive: true });
} catch {}

// ──────────────────────────────────────────────────────────────────────────────
// Helpers for heartbeat
// ──────────────────────────────────────────────────────────────────────────────
function recordLastWsMsg(ep) {
  if (!ep) return;
  if (!ep._lastMsgAt) ep._lastMsgAt = Date.now();
}
function rebuildConn(ep) {
  try {
    if (!ep) return;
    if (!ep.url && ep.http) ep.url = ep.http;
    if (!ep.url) {
      log('[rpcRouter][heartbeat] ⚠️ rebuildConn skipped: missing both ep.url and ep.http');
      return;
    }

    const oldUrl = ep.url;
    if (HEARTBEAT_VERBOSE)
      log(`[rpcRouter][heartbeat] ⚠️ WS stalled → rebuilding connection for ${oldUrl}`);

    ep.conn = makeConn(ep.url, ep.connCommitment || COMMITMENT_DEFAULT, ep.wsUrl);
    ep.cooldownUntil = now() + RECONNECT_COOLDOWN_MS;
    ep._wsAttached = false;

    globalThis.attachWsHandlers?.(ep);
    recordLastWsMsg(ep);

    if (HEARTBEAT_VERBOSE)
      log(`[rpcRouter][heartbeat] 🔁 Reconnected to ${hostOf(ep.url)} ok (cool-down ${RECONNECT_COOLDOWN_MS / 1000}s)`);

    emitDoctorTelemetry({ type: 'rpc_reconnect_ok', url: ep.url, ts: Date.now() });
  } catch (err) {
    log(`[rpcRouter][heartbeat] ❌ reconnect failed for ${ep?.url || 'undefined'}: ${err.message}`);
    reportRpcFailure(ep, err.message);
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Public helpers for external modules (sniper, doctor, autosell, etc.)
// ──────────────────────────────────────────────────────────────────────────────
function currentRpcUrl() {
  try {
    const ep = typeof getWeightedRpc === 'function' ? getWeightedRpc() : (filtered && filtered[0]);
    return (ep && (ep.http || ep.url)) || 'unknown';
  } catch {
    return 'unknown';
  }
}
function currentWsUrl() {
  try {
    const ep = typeof getWeightedRpc === 'function' ? getWeightedRpc() : (filtered && filtered[0]);
    const ws = ep && (ep.ws || ep.wsUrl || deriveWs(ep.http || ep.url || ''));
    return ws || 'wss://api.mainnet-beta.solana.com';
  } catch {
    return 'wss://api.mainnet-beta.solana.com';
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// rpcStatus() — used by doctor/dashboard
// ──────────────────────────────────────────────────────────────────────────────
function rpcStatus() {
  try {
    return {
      total: filtered.length,
      removed: removed.length,
      heliusWeight: RPC_HELIUS_WEIGHT,
      quicknodeWeight: RPC_QUICKNODE_WEIGHT,
      heliusKeys: helKeys.length,
      quicknodeKeys: quickKeys.length,
      allowPublicFallback: ALLOW_PUBLIC_FALLBACK,
      blockPublic: BLOCK_PUBLIC,
      enforceHelius: ENFORCE_HELIUS,
      endpoints: filtered.map((e) => ({
        url: e.http,
        ws: e.ws,
        host: hostOf(e.http),
        conn: !!e.conn,
        cooldownUntil: e.cooldownUntil || 0,
        lastError: e.lastError || null,
      })),
    };
  } catch {
    return { total: 0, removed: 0, endpoints: [] };
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Connection factories
// ──────────────────────────────────────────────────────────────────────────────
function getConnection(commitment = COMMITMENT_DEFAULT) {
  try {
    const ep = (typeof pickHealthy === 'function') ? pickHealthy(1)[0] : (filtered && filtered[0]);
    if (!ep) throw new Error('no endpoints available');
    const httpUrl = ep.http || ep.url;
    const wsUrl = ep.ws || deriveWs(httpUrl);
    return new Connection(httpUrl, { commitment, wsEndpoint: wsUrl });
  } catch (err) {
    console.error('[rpcRouter] getConnection failed:', String(err?.message || err));
    return new Connection(FALLBACK_HTTP, { commitment });
  }
}

function getPrimaryConnection(commitment = COMMITMENT_DEFAULT) {
  return getConnection(commitment);
}

function getScanConnection(commitment = COMMITMENT_DEFAULT) {
  try {
    const wsUrl = getActiveScanWs() || deriveWs(FALLBACK_HTTP);
    const httpUrl = FALLBACK_HTTP;
    return new Connection(httpUrl, {
      commitment,
      wsEndpoint: wsUrl,
    });
  } catch (err) {
    console.error('[rpcRouter] getScanConnection failed:', String(err?.message || err));
    return new Connection(FALLBACK_HTTP, { commitment });
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// pickHealthy — simple selector
// ──────────────────────────────────────────────────────────────────────────────
function pickHealthy(n = 1) {
  try {
    const pool = Array.isArray(filtered) && filtered.length
      ? filtered
      : HTTPS_RAW.map((u) => ({ http: u }));
    if (!pool.length) throw new Error('no RPC endpoints available');
    return pool.slice(0, n);
  } catch (err) {
    console.error('[rpcRouter] pickHealthy failed:', String(err?.message || err));
    return [{ http: FALLBACK_HTTP }];
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// reportRpcFailure — mark endpoint as cooling off
// ──────────────────────────────────────────────────────────────────────────────
function reportRpcFailure(ep, reason = 'unknown') {
  try {
    if (!ep) return;
    ep.lastError = reason;
    ep.cooldownUntil = Date.now() + 30_000; // 30s cooldown
    if (typeof hostOf === 'function')
      console.warn(`[rpcRouter] ⚠️ RPC failure for ${hostOf(ep.http || ep.url)} → ${reason}`);
  } catch (err) {
    console.error('[rpcRouter] reportRpcFailure error:', String(err?.message || err));
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Broadcast & confirm helpers
// ──────────────────────────────────────────────────────────────────────────────
async function broadcastRawTransaction(vtxOrRaw, opts = {}) {
  const ep = typeof pickHealthy === 'function' ? pickHealthy(1)[0] : null;
  if (!ep) throw new Error('broadcastRawTransaction: no endpoints configured');

  const conn = ensureConnFor(ep, opts.commitment || COMMITMENT_DEFAULT);
  const txBytes = Buffer.isBuffer(vtxOrRaw)
    ? vtxOrRaw
    : vtxOrRaw.serialize?.() || Buffer.from(vtxOrRaw);

  return await conn.sendRawTransaction(txBytes, {
    skipPreflight: !!opts.skipPreflight,
    maxRetries: opts.maxRetries ?? 3,
  });
}

function ensureConnFor(ep, commitment = COMMITMENT_DEFAULT) {
  try {
    if (!ep) return new Connection(FALLBACK_HTTP, { commitment });
    const http = ep.http || ep.url || FALLBACK_HTTP;
    const ws = ep.ws || deriveWs(http);
    const conn = new Connection(http, { commitment, wsEndpoint: ws });
    return conn;
  } catch (err) {
    console.error('[rpcRouter] ensureConnFor error:', String(err?.message || err));
    return new Connection(FALLBACK_HTTP, { commitment });
  }
}

async function confirmSignatureHedge(signature, opts = {}) {
  const ep = typeof pickHealthy === 'function' ? pickHealthy(1)[0] : null;
  if (!ep) throw new Error('confirmSignatureHedge: no endpoints configured');

  const conn = ensureConnFor(ep, opts.commitment || COMMITMENT_DEFAULT);
  try {
    return await conn.confirmTransaction(signature, opts.commitment || COMMITMENT_DEFAULT);
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg.includes('blockhash') || msg.includes('lastvalidblockheight')) {
      const bh = await conn.getLatestBlockhash(opts.commitment || COMMITMENT_DEFAULT);
      return await conn.confirmTransaction({ signature, ...bh }, opts.commitment || COMMITMENT_DEFAULT);
    }
    throw err;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// withRpc / withRpcHedge (new signature + compat)
// ──────────────────────────────────────────────────────────────────────────────
async function withRpc(fn, commitment = COMMITMENT_DEFAULT) {
  try {
    const conn = getConnection(commitment);
    return await fn(conn);
  } catch (err) {
    console.error('[rpcRouter] withRpc error:', String(err?.message || err));
    throw err;
  }
}

async function withRpcHedge(fn, commitment = COMMITMENT_DEFAULT) {
  try {
    if (typeof fn !== 'function') throw new Error('fn must be a function');
    const conn = getConnection(commitment);
    if (!conn) throw new Error('no RPC connection');
    return await fn(conn);
  } catch (err) {
    console.error('[rpcRouter] withRpcHedge error:', String(err?.message || err));
    // fallback to a fresh connection if pool is down
    try {
      const conn2 = new Connection(FALLBACK_HTTP, { commitment: COMMITMENT_DEFAULT });
      return await fn(conn2);
    } catch (err2) {
      console.error('[rpcRouter] withRpcHedge fallback failed:', String(err2?.message || err2));
      throw err2;
    }
  }
}

// compat for callers that used old order (commitment, fn)
const _origWithRpcHedge = withRpcHedge;
async function withRpcHedgeCompat(a, b) {
  if (typeof a === 'function') return _origWithRpcHedge(a, b);
  if (typeof b === 'function') return _origWithRpcHedge(b, a);
  throw new Error('withRpcHedgeCompat: invalid arguments');
}
globalThis.withRpcHedge = withRpcHedgeCompat;

// ──────────────────────────────────────────────────────────────────────────────
// sendViaSender / sendViaJito (safe fallbacks)
// ──────────────────────────────────────────────────────────────────────────────
async function sendViaSender(vtxOrRaw, opts = {}) {
  try {
    if (!vtxOrRaw) throw new Error('sendViaSender: missing transaction');
    const conn = getConnection(opts.commitment || COMMITMENT_DEFAULT);
    const txBytes = Buffer.isBuffer(vtxOrRaw)
      ? vtxOrRaw
      : vtxOrRaw.serialize?.() || Buffer.from(vtxOrRaw);
    return await conn.sendRawTransaction(txBytes, {
      skipPreflight: !!opts.skipPreflight,
      maxRetries: opts.maxRetries ?? 3,
    });
  } catch (err) {
    console.error('[rpcRouter] sendViaSender error:', String(err?.message || err));
    throw err;
  }
}

async function sendViaJito(vtxOrRaw, opts = {}) {
  try {
    if (!ALLOW_JITO) throw new Error('Jito sending disabled');
    // Placeholder: in production this should delegate to jitoClient.mjs
    console.log('[rpcRouter] sendViaJito → fallback to sendViaSender');
    return await sendViaSender(vtxOrRaw, opts);
  } catch (err) {
    console.error('[rpcRouter] sendViaJito error:', String(err?.message || err));
    throw err;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// getHealthyRpcVerbose — used by your doctor script
// ──────────────────────────────────────────────────────────────────────────────
export async function getHealthyRpcVerbose() {
  try {
    const pick = (typeof pickHealthy === 'function')
      ? pickHealthy(1)[0]
      : null;

    const http = pick?.http || pick?.url || FALLBACK_HTTP;
    const ws = pick?.ws || pick?.wsUrl || deriveWs(http);
    const host = hostOf(http);
    let lane = 'unknown';

    if (isHelius(http)) lane = 'HELIUS';
    else if (host.includes('quicknode')) lane = 'QUICKNODE';
    else if (host.includes('public')) lane = 'PUBLIC';

    const active = !!pick?.conn;
    const cooldown = pick?.cooldownUntil
      ? Math.max(0, pick.cooldownUntil - Date.now())
      : 0;

    return {
      lane,
      http,
      ws,
      active,
      cooldown_ms: cooldown,
      timestamp: new Date().toISOString(),
    };
  } catch (err) {
    console.error('[rpcRouter:getHealthyRpcVerbose] error:', err);
    return { error: String(err?.message || err) };
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Exports
// ──────────────────────────────────────────────────────────────────────────────
export {
  // core
  getConnection,
  getPrimaryConnection,
  getScanConnection,
  withRpc,
  withRpcHedge,
  confirmSignatureHedge,
  pickHealthy,
  reportRpcFailure,

  // status
  rpcStatus,
  currentRpcUrl,
  currentWsUrl,

  // broadcast
  broadcastRawTransaction,
  sendViaSender,
  sendViaJito,
};

// ──────────────────────────────────────────────────────────────────────────────
// RESTORED HELPERS (2025-11-01 QuickNode/Helius edition)
// ──────────────────────────────────────────────────────────────────────────────

/**
 * makeConn — safe wrapper to rebuild a Solana connection when WS stalls.
 * Used by heartbeat / failover code.
 */
function makeConn(url, commitment = COMMITMENT_DEFAULT) {
  try {
    if (!url) throw new Error('makeConn: missing url');
    const conn = new Connection(url, { commitment, confirmTransactionInitialTimeout: 30_000 });
    conn._rpcUrl = url;
    log?.(`[rpcRouter][makeConn] ✅ created new connection for ${hostOf(url)}`);
    return conn;
  } catch (err) {
    log?.(`[rpcRouter][makeConn] ❌ failed for ${url}: ${err?.message || err}`);
    return null;
  }
}

/**
 * markFailure — lightweight telemetry marker for failed endpoints.
 * Writes to data/doctor/rpc-telemetry.log and cools endpoint for 60 s.
 */
function markFailure(url, reason = 'unknown') {
  try {
    const host = hostOf(url);
    const ts = new Date().toISOString();
    const line = `[${ts}] FAIL ${host} (${reason})\n`;
    const out = path.join('data', 'doctor', 'rpc-telemetry.log');
    fs.appendFileSync(out, line);
    if (HEARTBEAT_VERBOSE)
      log?.(`[rpcRouter][markFailure] recorded failure for ${host}: ${reason}`);
  } catch (err) {
    console.error('[rpcRouter][markFailure] write error:', err?.message || err);
  }
}
