// File: bot/utils/rateLimiters.mjs
// Purpose: Rate-limiter + per-mint cooldowns + sell-quarantine.
// 2025-10 production patch — merged features:
//   - Adaptive decay on repeated 429s with floor at 50% (per lane & global JUP).
//   - Multi-key rotation support for RPC/Jupiter lanes via JUP_API_KEYS and helper functions.
//   - Method-specific lanes (JUP, HELIUS, DEX, JITO).
//   - Modern quarantine logging (structured JSON lines to data/doctor.log).
//   - Telemetry snapshot support (telemetrySnapshot()).
//   - Verbose logging with [RATE] tag and inline comments.
//   - Uses fs.promises for async logging where possible.
//   - Auto telemetry reporter every 30s (non-blocking).
//   - Respect provider guidelines (burst / sliding window / multi-key).
//   - Fully dynamic Pro ↔ Ultra selection by default (ULTRA_ENABLED on unless explicitly false).
// //
// WARNING: This module is critical. Do not remove persistent files unless you know what you're doing.
//
// Exports (main):
//   withJupQuota, withJupQuotaForMint, jupQuotaStatus, report429Host, jupRotateKey, jupCurrentApiKey,
//   withHeliusQuota, withDexQuota, withJitoQuota, telemetrySnapshot, telemetrySnapshotSyncSafe,
//   mint cooldown / quarantine helpers and debugDump
//
// ------------------------------------------------------------------------------

import dotenv from 'dotenv';
dotenv.config();

import { log as _log } from './logger.mjs';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import os from 'os';

const log = (...a) => (_log ? _log(...a) : console.log(...a));

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..', '..');

// --------------------------- persistence paths ------------------------------
const DATA_DIR = path.join(ROOT, 'data');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}
const STRIKES_FILE = path.join(DATA_DIR, 'sellStrikes.json');
const QUAR_FILE    = path.join(DATA_DIR, 'sellQuarantine.json');
const DOCTOR_LOG   = path.join(DATA_DIR, 'doctor.log'); // unified structured log

// --------------------------- helpers for JSON persistence ------------------
function safeReadJsonSync(fp, fb = {}) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8') || 'null') || fb; } catch { return fb; }
}
function safeWriteJsonSync(fp, obj) {
  try { fs.writeFileSync(fp, JSON.stringify(obj, null, 2)); } catch (e) { /* best-effort */ }
}

// --------------------------- persisted state -------------------------------
let _STRIKES = safeReadJsonSync(STRIKES_FILE, {});
let _QUAR    = safeReadJsonSync(QUAR_FILE, {});

// helpers
function persistStrikes() { try { fs.writeFileSync(STRIKES_FILE, JSON.stringify(_STRIKES, null, 2)); } catch {} }
function persistQuar()    { try { fs.writeFileSync(QUAR_FILE, JSON.stringify(_QUAR, null, 2)); } catch {} }

// --------------------------- env knobs --------------------------------------
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

// Global (JUP core) – honour aliases
const ENV_QPM = num(
  process.env.GLOBAL_QPM ?? process.env.JUP_QPM ?? (process.env.JUP_GLOBAL_RPS ? Number(process.env.JUP_GLOBAL_RPS) * 60 : undefined),
  50
);
const ENV_BURST = num(process.env.GLOBAL_BURST ?? process.env.JUP_BURST, 10);
const ENV_CONC  = num(process.env.GLOBAL_MAX_CONCURRENCY ?? process.env.JUP_MAX_CONCURRENCY, 4);

// ============================================================================
// 🧭 Pro <-> Ultra selection — fully dynamic and enabled by default
// If ULTRA_ENABLED is unset or not explicitly 'false' it will prefer Ultra when base URL indicates Ultra.
// ----------------------------------------------------------------------------
const ULTRA_ENABLED_BY_DEFAULT = true;
const useUltraEnv = process.env.ULTRA_ENABLED;
const useUltra = (typeof useUltraEnv === 'undefined' || useUltraEnv === null)
  ? ULTRA_ENABLED_BY_DEFAULT
  : String(useUltraEnv).toLowerCase() !== 'false';

if (!useUltra) {
  console.log('[RATE:JUP] Ultra lane disabled by env (Pro-only mode forced)');
} else {
  console.log('[RATE:JUP] Ultra lane allowed (dynamic Pro↔Ultra selection enabled)');
}

// Force-correct Jupiter header builder for requests (Pro -> x-api-key header)
export function getJupProHeaders() {
  return {
    accept: process.env.JUP_ACCEPT || 'application/json',
    [process.env.JUP_AUTH_HEADER || 'x-api-key']:
      process.env.PRO_API_KEY || process.env.JUP_API_KEY || '',
    'User-Agent': process.env.JUP_USER_AGENT || 'solana-sniper-bot/1.0',
  };
}

// ------------------ MULTI-KEY ROTATION (Jupiter / RPC) -----------------------
// Accept formats:
//   - JUP_API_KEYS as JSON array string: '["key1","key2"]'
//   - or a comma-separated env value: "key1,key2"
// If JUP_API_KEY is present (single key) we'll include it as well for compatibility.
let JUP_API_KEYS = [];
try {
  if (process.env.JUP_API_KEYS) {
    try { JUP_API_KEYS = JSON.parse(process.env.JUP_API_KEYS); }
    catch { JUP_API_KEYS = String(process.env.JUP_API_KEYS).split(',').map(s => s.trim()).filter(Boolean); }
  }
} catch (e) { JUP_API_KEYS = []; }
if (!JUP_API_KEYS.length && process.env.JUP_API_KEY) {
  JUP_API_KEYS = [String(process.env.JUP_API_KEY).trim()];
}

// rotation state (in-memory). Persisting rotation index is intentionally omitted to avoid file churn.
let _jupKeyIndex = 0;
// Expose helper to pick next key (round-robin). Returns null if none.
export function jupNextApiKey() {
  if (!Array.isArray(JUP_API_KEYS) || JUP_API_KEYS.length === 0) return null;
  _jupKeyIndex = (_jupKeyIndex + 1) % JUP_API_KEYS.length;
  return JUP_API_KEYS[_jupKeyIndex];
}
function legacyJupCurrentApiKey() {  if (!Array.isArray(JUP_API_KEYS) || JUP_API_KEYS.length === 0) return null;
  return JUP_API_KEYS[_jupKeyIndex % JUP_API_KEYS.length] || null;
}
// Rotate to next key proactively (useful after 429s or host-specific backoff)
function legacyJupRotateKey() {
  if (!Array.isArray(JUP_API_KEYS) || JUP_API_KEYS.length <= 1) return jupCurrentApiKey();
  _jupKeyIndex = (_jupKeyIndex + 1) % JUP_API_KEYS.length;
  const k = jupCurrentApiKey();
  writeDoctorLog({ type:'jup_key_rotate', newIndex:_jupKeyIndex, keyMasked:k ? `${k.slice(0,6)}...` : null }).catch(()=>{});
  log(`[RATE] rotated JUP API key → index=${_jupKeyIndex}`);
  return k;
}

// --------------------------- Quarantine knobs (patched) ---------------------
const QUARANTINE_STRIKES = Number(
  process.env.MAX_SELL_ATTEMPTS_TOTAL ?? process.env.AUTOSELL_STRIKES_FOR_QUARANTINE ?? 3
);
const QUARANTINE_TTL_MS = (() => {
  const forever =
    String(process.env.PARK_DEAD_FOREVER ?? process.env.AUTOSELL_QUARANTINE_FOREVER ?? 'false').toLowerCase() === 'true';
  if (forever) return 0;
  const ttlMin = Number(process.env.SELL_DEAD_TTL_MIN ?? 60); // minutes
  return Number(process.env.AUTOSELL_QUARANTINE_MS ?? ttlMin * 60_000);
})();

// Per-mint backoffs (JUP)
const ENV_M_NO_ROUTE_MS        = num(process.env.GLOBAL_MINT_BACKOFF_NO_ROUTE_MS ?? process.env.JUP_MINT_BACKOFF_NO_ROUTE_MS, 2500);
const ENV_M_NOT_TRADABLE_MS    = num(process.env.GLOBAL_MINT_BACKOFF_NOT_TRADABLE_MS ?? process.env.JUP_MINT_BACKOFF_NOT_TRADABLE_MS, 8000);
const ENV_M_SELL_ROUTE_WAIT_MS = num(process.env.GLOBAL_MINT_BACKOFF_SELL_ROUTE_MS ?? process.env.JUP_MINT_BACKOFF_SELL_ROUTE_MS, 4000);
const ENV_M_MAX_COOL_MS        = num(process.env.GLOBAL_MINT_BACKOFF_MAX_MS ?? process.env.JUP_MINT_BACKOFF_MAX_MS, 60000);

// Quote de-dupe
const QUOTE_DEDUPE_MS = Number(process.env.QUOTE_DEDUPE_MS ?? 60000);

// -------------------------- adaptive decay policy ---------------------------
const DECAY_FACTOR     = Number(process.env.RL_DECAY_FACTOR ?? 0.75);     // multiply current by this on each strike
const DECAY_FLOOR_PCT  = Number(process.env.RL_DECAY_FLOOR_PCT ?? 50) / 100; // e.g. 0.50
const RECOVERY_INTERVAL_MS = Number(process.env.RL_RECOVERY_MS ?? 60_000);  // after this quiet time, gently recover

// -------------------------- global token-bucket -------------------------------
let tokens       = Math.max(0, ENV_BURST | 0);
let lastRefill   = Date.now();
let inFlight     = 0;

let cooldownUntil = 0;
let strikeCount   = 0;
let lastStrikeAt  = 0;

const mintCooldowns   = new Map();
const _mintQuoteUntil = new Map();

// -------------------------- helper utilities -------------------------------
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const now   = () => Date.now();

function jitter(msVal, perc = 0.12) {
  const base = Math.max(0, Number(msVal) || 0);
  const d    = Math.floor(base * perc);
  const j    = Math.floor(Math.random() * (d + 1));
  return base + (Math.random() < 0.5 ? -j : j);
}
function clampMs(msVal, maxMs = ENV_M_MAX_COOL_MS) {
  const n = Math.max(0, Number(msVal) || 0);
  return Math.min(n, maxMs);
}

function parseRetryAfterMs(res) {
  try {
    const getter = res?.headers?.get?.bind(res?.headers);
    const h      = getter ? getter('retry-after') : null;
    if (!h) return 0;
    const secs = Number(h);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const when = Date.parse(h);
    if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  } catch {}
  return 0;
}

// -------------------------- structured doctor logging -------------------------
async function writeDoctorLog(obj) {
  const line = JSON.stringify({ ts: new Date().toISOString(), host: os.hostname(), ...obj }) + '\n';
  try {
    await fsp.appendFile(DOCTOR_LOG, line);
  } catch (e) {
    try { fs.appendFileSync(DOCTOR_LOG, line); } catch {}
  }
}

// synchronous small helper for immediate log entries
function writeDoctorLogSync(obj) {
  const line = JSON.stringify({ ts: new Date().toISOString(), host: os.hostname(), ...obj }) + '\n';
  try { fs.appendFileSync(DOCTOR_LOG, line); } catch { /* ignore */ }
}

// ---------- strike / quarantine helpers (modernised logging) ----------
function _rl_saveStrikes() { try { fs.writeFileSync(STRIKES_FILE, JSON.stringify(_STRIKES, null, 2)); } catch {} }
function _rl_saveQuar()    { try { fs.writeFileSync(QUAR_FILE,   JSON.stringify(_QUAR, null, 2)); } catch {} }

function _rl_bumpStrike(mint) {
  if (!mint) return 0;
  _STRIKES[mint] = (_STRIKES[mint] || 0) + 1;
  _rl_saveStrikes();
  const entry = { type: 'strike_bump', mint, strikes: _STRIKES[mint] };
  writeDoctorLog(entry).catch(() => {});
  return _STRIKES[mint];
}

function _rl_quarantine(mint, ttlMs, reason = 'QUARANTINE') {
  if (!mint) return;
  const forever =
    String(process.env.AUTOSELL_QUARANTINE_FOREVER ?? process.env.PARK_DEAD_FOREVER ?? 'false').toLowerCase() === 'true'
    || (Number(ttlMs) || 0) <= 0;
  _QUAR[mint] = forever ? -1 : (Date.now() + Math.max(0, Number(ttlMs)||0));
  _rl_saveQuar();

  const ev = {
    type: 'quarantine',
    mint,
    forever,
    ttlMs: forever ? null : Number(ttlMs) || 0,
    reason,
    snapshot: telemetrySnapshotSyncSafe(),
  };
  writeDoctorLog(ev).catch(() => {});
  try { mintSetCooldown(mint, forever ? 365*24*60*60*1000 : Number(ttlMs)||0); } catch {}
  log(`[RATE] ${reason}: ${mint} ⇒ ${forever ? 'PERMANENT' : `cool ${(ttlMs/60000).toFixed(1)}m`}` );
}

// --------------------------- query helpers --------------------------------
function _rl_isQuarantined(mint) {
  if (!mint) return false;
  const v = _QUAR[mint];
  if (v === -1) return true;
  if (typeof v === 'number' && v > Date.now()) return true;
  if (typeof v === 'number' && v <= Date.now()) { delete _QUAR[mint]; _rl_saveQuar(); }
  return false;
}

// --------------------------- env & runtime helpers --------------------------
function disabledNow() {
  const v = (globalThis?.strategyOverrides?.JUP_DISABLE_QUOTA
    ?? process.env.GLOBAL_DISABLE_QUOTA
    ?? process.env.JUP_DISABLE_QUOTA
    ?? 'false');
  return String(v).toLowerCase() === 'true';
}
function qpmNow() {
  const v = Number(globalThis?.strategyOverrides?.GLOBAL_QPM ?? globalThis?.strategyOverrides?.JUP_QPM);
  return Number.isFinite(v) ? v : ENV_QPM;
}
function burstNow() {
  const v = Number(globalThis?.strategyOverrides?.GLOBAL_BURST ?? globalThis?.strategyOverrides?.JUP_BURST);
  return Number.isFinite(v) ? v : ENV_BURST;
}
function maxConcNow() {
  const v = Number(globalThis?.strategyOverrides?.GLOBAL_MAX_CONCURRENCY ?? globalThis?.strategyOverrides?.JUP_MAX_CONCURRENCY);
  return Number.isFinite(v) ? v : ENV_CONC;
}

// -------------------------- JUP global backoff -----------------------------
export function report429(msOrRes = null) {
  const nowTs      = Date.now();
  const envDefault = Number(process.env.JUP_429_BACKOFF_MS ?? process.env.HTTP_COOLDOWN_JUP_MS ?? 300000);
  let baseMs       = 0;
  if (typeof msOrRes === 'number') baseMs = Math.max(0, msOrRes);
  else if (msOrRes)     baseMs = parseRetryAfterMs(msOrRes) || envDefault;
  else                  baseMs = envDefault;

  if (nowTs - lastStrikeAt < 20000) strikeCount = Math.min(strikeCount + 1, 12);
  else strikeCount = 1;
  lastStrikeAt = nowTs;

  const backoff = Math.max(baseMs, Math.floor(baseMs * Math.pow(2, strikeCount - 1)));
  cooldownUntil   = Math.max(cooldownUntil, nowTs + backoff);

  const entry = {
    type: 'jup_global_429',
    backoffMs: backoff,
    strikes: strikeCount,
    coolingUntil: cooldownUntil,
  };
  writeDoctorLog(entry).catch(() => {});
  log(`[RATE] 429 cooldown (+${backoff}ms) → ${new Date(cooldownUntil).toISOString()}`);
}

export function report429Host(hostOrRes, fallbackMs = 12000) {
  if (hostOrRes && typeof hostOrRes === 'object' && 'headers' in hostOrRes) {
    report429(hostOrRes);
    return;
  }
  const s = String(hostOrRes || '');
  const isJup = /(\/\/|\.)?(lite-api\.jup\.ag|quote-api\.jup\.ag|jup\.ag)\b/i.test(s);
  const envJup = Number(process.env.JUP_429_BACKOFF_MS ?? process.env.HTTP_COOLDOWN_JUP_MS ?? 300000);
  // If JUP 429s, rotate key to give another key a shot (best-effort).
  if (isJup && JUP_API_KEYS.length > 1) {
    // rotate proactively on host-specific 429 reports
    try { jupRotateKey(); } catch {}
  }
  report429(isJup ? envJup : fallbackMs);
}

export function jupSetCooldown(ms = 15000) {
  cooldownUntil = Math.max(cooldownUntil, Date.now() + Math.max(0, ms));
}
export function jupClearCooldown() { cooldownUntil = 0; strikeCount = 0; }
export function isJupCooling() { return Date.now() < cooldownUntil; }
export function jupCooldownRemainingMs() { return Math.max(0, cooldownUntil - Date.now()); }

export function jupQuotaStatus() {
  return {
    tokens: Math.max(0, Math.floor(tokens)),
    burst: burstNow(),
    qpm: qpmNow(),
    inFlight,
    maxConcurrency: maxConcNow(),
    coolingMs: jupCooldownRemainingMs(),
    strikes: strikeCount,
    disabled: disabledNow(),
    mintGates: mintCooldowns.size,
    quarantined: Object.keys(_QUAR).length,
    jupKeysCount: JUP_API_KEYS.length,
    jupCurrentKeyIndex: _jupKeyIndex,
  };
}

// ------------------------ per-mint backoff & quarantine ---------------------
function _getMintRow(mint) {
  const k   = String(mint || '').trim();
  if (!k) return null;
  let row = mintCooldowns.get(k);
  if (!row) {
    row = { until: 0, strikes: 0, lastAt: 0, lastReason: null };
    mintCooldowns.set(k, row);
  }
  return row;
}

export function reportMintBackoff(mint, reason = 'DEFAULT', baseMs) {
  const row = _getMintRow(mint);
  if (!row) return;

  const nowTs = Date.now();
  const base  = clampMs(baseMs ?? ({

      NO_ROUTE           : ENV_M_NO_ROUTE_MS,
      NOT_TRADABLE       : ENV_M_NOT_TRADABLE_MS,
      SELL_ROUTE_NOT_READY: ENV_M_SELL_ROUTE_WAIT_MS,
      DEFAULT            : 2000,
  }[reason] ?? 2000));

  if (nowTs - row.lastAt < 15000) row.strikes = Math.min(row.strikes + 1, 8);
  else row.strikes = 1;

  row.lastAt     = nowTs;
  row.lastReason = reason;

  const delta = Math.min(ENV_M_MAX_COOL_MS, base * Math.pow(1.8, row.strikes - 1));
  row.until       = Math.max(row.until, nowTs + jitter(delta, 0.15));
  log(`[RATE] mint=${mint} reason=${reason} → cool ${Math.round(delta)}ms (strikes=${row.strikes})`);
}

export function reportNoRoute(mint, ms) {
  reportMintBackoff(mint, 'NO_ROUTE', ms);
  try {
    const strikes = _rl_bumpStrike(mint);
    if (strikes >= QUARANTINE_STRIKES) {
      _rl_quarantine(mint, QUARANTINE_TTL_MS, 'NO_ROUTE_QUARANTINE');
    }
  } catch {}
}
export function reportNotTradable(mint, ms) {
  reportMintBackoff(mint, 'NOT_TRADABLE', ms);
  try {
    const strikes = _rl_bumpStrike(mint);
    if (strikes >= QUARANTINE_STRIKES) {
      _rl_quarantine(mint, QUARANTINE_TTL_MS, 'NOT_TRADABLE_QUARANTINE');
    }
  } catch {}
}
export function reportSellRouteNotReady(mint, ms) { reportMintBackoff(mint, 'SELL_ROUTE_NOT_READY', ms); }

export function isMintCooling(mint) {
  if (_rl_isQuarantined(mint)) return true;
  const row = _getMintRow(mint);
  return !!row && Date.now() < row.until;
}
export function isMintQuarantined(mint) { return _rl_isQuarantined(mint); }

export function mintCooldownRemainingMs(mint) {
  if (_rl_isQuarantined(mint)) return 9e15;
  const row = _getMintRow(mint);
  if (!row) return 0;
  return Math.max(0, row.until - Date.now());
}

export function mintSetCooldown(mint, ms = 5000) {
  const row = _getMintRow(mint);
  if (!row) return;
  row.until   = Math.max(row.until, Date.now() + clampMs(ms));
  row.lastAt  = Date.now();
  row.lastReason = 'MANUAL';
}
export function mintClearCooldown(mint) {
  try { if (mint && _QUAR[mint] != null) { delete _QUAR[mint]; _rl_saveQuar(); } } catch {}
  const row = _getMintRow(mint);
  if (row) {
    row.until     = 0;
    row.strikes   = 0;
    row.lastReason = null;
  }
}

/** Introspect current per-mint backoff state (for logs/UI). */
export function mintBackoffInfo(mint) {
  const row = _getMintRow(mint);
  if (!row) return { until: 0, remainingMs: 0, strikes: 0, lastReason: null, quarantined: _rl_isQuarantined(mint) };
  const remainingMs = Math.max(0, row.until - Date.now());
  return {
    until: row.until,
    remainingMs,
    strikes: row.strikes | 0,
    lastReason: row.lastReason || null,
    quarantined: _rl_isQuarantined(mint),
  };
}

// --------------------------- Quote de-dupe helpers --------------------------
export function reserveMintQuoteWindow(mint) {
  const nowTs = Date.now();
  const k = String(mint || '');
  if (!k) return false;
  const until = _mintQuoteUntil.get(k) || 0;
  if (nowTs < until) return false; // dedupe active
  _mintQuoteUntil.set(k, nowTs + QUOTE_DEDUPE_MS);
  return true;
}
export function mintQuoteWindowRemainingMs(mint) {
  const until = _mintQuoteUntil.get(String(mint || '')) || 0;
  return Math.max(0, until - Date.now());
}
export function clearMintQuoteWindow(mint) {
  _mintQuoteUntil.delete(String(mint || ''));
}

// --------------------------- Park & lists (UI/TG) -----------------------------
export function parkForever(mint) { try { _rl_quarantine(mint, 0, 'MANUAL_FOREVER'); } catch {} }
export function isParked(mint) { return _rl_isQuarantined(mint); }
export function listQuarantined() {
  return Object.entries(_QUAR).map(([mint, until]) => ({ mint, until }));
}
export function listSellStrikes() {
  return Object.entries(_STRIKES).map(([mint, strikes]) => ({ mint, strikes }));
}

// ---------------------- One-liner skipper for pipelines -----------------------
export function shouldSkipMint(mint) {
  return isMintCooling(mint) || isParked(mint) || mintQuoteWindowRemainingMs(mint) > 0;
}

// ----------------------- global token-bucket mechanics ------------------------
function refill() {
  const nowTs = Date.now();
  const cap   = Math.max(0, (ENV_BURST | 0));
  if (tokens > cap) tokens = cap;

  const qpm = qpmNow();
  if (!Number.isFinite(qpm) || qpm <= 0) {
    tokens     = cap;
    lastRefill = nowTs;
    return;
  }
  const dt     = Math.max(0, nowTs - lastRefill);
  const rate   = qpm / 60000;
  tokens       = Math.min(cap, tokens + dt * rate);
  lastRefill   = nowTs;
}

async function takeGlobalToken() {
  if (disabledNow()) { inFlight += 1; return; }
  for (;;) {
    refill();

    if (isJupCooling())                    { await sleep(200); continue; }
    if (inFlight >= maxConcNow())         { await sleep(10);  continue; }
    if (tokens >= 1) {
      tokens     -= 1;
      inFlight   += 1;
      return;
    }
    await sleep(25);
  }
}

// Wait per-mint gate
async function waitMintGate(mint) {
  if (!mint || disabledNow()) return;
  while (isMintCooling(mint)) {
    const remain = mintCooldownRemainingMs(mint);
    await sleep(Math.min(250, Math.max(60, remain % 200)));
  }
}

// ────────────────────────────────────────────────────────────────
// Jupiter Auth Probe + key-quarantine + auto-detect tier init
// ────────────────────────────────────────────────────────────────
import { getJupBaseUrl, getJupHeaders } from './env.mjs';
import fetch from 'node-fetch';

// Build resilient headers for both Pro & Ultra endpoints (with live key rotation)
function makeJupHeaders(tier = 'PRO') {
  const envHeaders =
    typeof getJupHeaders === 'function'
      ? getJupHeaders(tier)
      : {
          accept: 'application/json',
          'user-agent': 'solana-sniper-bot/1.0',
        };

  // Prefer actively-rotated key helper if available, else fall back to env keys
  const activeKey =
    (typeof jupCurrentApiKey === 'function' ? jupCurrentApiKey() : null) ||
    process.env.JUP_API_KEY ||
    process.env.PRO_API_KEY ||
    process.env.ULTRA_API_KEY ||
    '';

  // Keep the returned shape compatible with other modules calling makeJupHeaders
  const hdrs = {
    ...envHeaders,
  };

  if (activeKey) {
    hdrs['x-api-key'] = activeKey;
    hdrs['X-API-KEY'] = activeKey;
  } else {
    // don't noisy log in production
    if (process.env.NODE_ENV !== 'production') {
      log('[RATE:JUP] ⚠️ makeJupHeaders: no active Jupiter API key found; proceeding with env/getJupHeaders fallback');
    }
  }

  return hdrs;
}

// Probe function used by rate limiter to validate active key
async function probeJupiterAuth({ tier = 'PRO', timeout = 5000 } = {}) {
  try {
    // Base URL: prefer dynamic getter, fallback to env or default
    const base =
      typeof getJupBaseUrl === 'function'
        ? getJupBaseUrl(tier)
        : process.env.JUP_BASE_URL || 'https://api.jup.ag';

    // Build headers using makeJupHeaders so rotation/quarantine is respected
    const headers = makeJupHeaders(tier);

    let url;
    if (String(tier || '').toUpperCase() === 'PRO') {
      const qpath = process.env.JUP_QUOTE_PATH || '/swap/v1/quote';
      url = `${base.replace(/\/$/, '')}${qpath}?inputMint=So11111111111111111111111111111111111111112&outputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&amount=1000`;
    } else {
      // Ultra: use /ultra/v1/search if available, fallback to /holdings
      const spath = process.env.ULTRA_SEARCH_PATH || '/ultra/v1/search';
      url = `${base.replace(/\/$/, '')}${spath}?q=SOL&limit=1`;
    }

    const res = await fetch(url, { headers, timeout });
    const status = res.status;
    if (status === 200) return { ok: true, status };
    if (status === 401) return { ok: false, unauthorized: true, status };
    return { ok: false, status };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

// ────────────────────────────────────────────────────────────────
// Jupiter key quarantine + auto-detect on module load
// ────────────────────────────────────────────────────────────────
const jupKeyQuarantine = new Map(); // key → expiresAt (ms)
const JUP_KEY_QUAR_MS = Number(process.env.RL_KEY_QUAR_MS ?? 5 * 60_000);

/** Return true if the given key is quarantined (and clear expired entries) */
function isKeyQuarantined(key) {
  if (!key) return false;
  const exp = jupKeyQuarantine.get(key);
  if (!exp) return false;
  if (Date.now() > exp) {
    jupKeyQuarantine.delete(key);
    return false;
  }
  return true;
}

/** Quarantine key for configured duration and write doctor log */
function quarantineKey(key, reason = 'authfail') {
  if (!key) return;
  const exp = Date.now() + JUP_KEY_QUAR_MS;
  jupKeyQuarantine.set(key, exp);
  log(`[RATE:JUP] 🔒 Quarantined key ${key.slice(0, 6)}… for ${(JUP_KEY_QUAR_MS / 60000).toFixed(1)} min (${reason})`);
  writeDoctorLog({ type: 'jup_key_quarantine', keyMasked: `${key.slice(0,6)}...`, reason, until: new Date(exp).toISOString() }).catch(()=>{});
}

// Patch jupCurrentApiKey / jupRotateKey behavior to skip quarantined keys if present
// (these originals should already be exported in this module — keep wrappers safe)
const _origJupCurrent = (typeof legacyJupCurrentApiKey === 'function') ? legacyJupCurrentApiKey : null;
const _origJupRotate  = (typeof legacyJupRotateKey === 'function') ? legacyJupRotateKey : null;

export function jupCurrentApiKeyPatched() {
  // Prefer original behavior if available
  let key = _origJupCurrent ? _origJupCurrent() : null;
  if (key && !isKeyQuarantined(key)) return key;

  // otherwise pick first non-quarantined from JUP_API_KEYS array
  if (Array.isArray(JUP_API_KEYS) && JUP_API_KEYS.length) {
    for (const k of JUP_API_KEYS) {
      if (!isKeyQuarantined(k)) return k;
    }
  }
  // fallback to env single key
  const envKey = process.env.JUP_API_KEY || process.env.PRO_API_KEY || process.env.ULTRA_API_KEY || null;
  if (envKey && !isKeyQuarantined(envKey)) return envKey;
  return key;
}
export const jupCurrentApiKey = jupCurrentApiKeyPatched;

function jupRotateKeyPatched() {
  // try original rotate to keep round-robin semantics
  let k = _origJupRotate ? _origJupRotate() : null;
  if (k && !isKeyQuarantined(k)) return k;

  // find first non-quarantined
  if (Array.isArray(JUP_API_KEYS) && JUP_API_KEYS.length) {
    for (const kk of JUP_API_KEYS) {
      if (!isKeyQuarantined(kk)) {
        // set _jupKeyIndex to this key's index if possible (best-effort)
        try {
          const idx = JUP_API_KEYS.indexOf(kk);
          if (typeof idx === 'number' && idx >= 0) _jupKeyIndex = idx;
        } catch {}
        return kk;
      }
    }
  }
  // fallback env key
  const envKey = process.env.JUP_API_KEY || process.env.PRO_API_KEY || process.env.ULTRA_API_KEY || null;
  if (envKey && !isKeyQuarantined(envKey)) return envKey;
  return k;
}
export const jupRotateKey = jupRotateKeyPatched;
/** Startup auto-detect between PRO and ULTRA tiers — returns detected tier or null */
export async function initJupiterTier() {
  const tiers = ['PRO', 'ULTRA'];
  for (const tier of tiers) {
    const r = await probeJupiterAuth({ tier, timeout: 5000 });
    if (r.ok) {
      globalThis.__JUP_ACTIVE_TIER = tier;
      process.env.JUP_TIER = tier;
      log(`[RATE:JUP] ✅ Detected working Jupiter tier: ${tier}`);
      await writeDoctorLog({ type: 'jup_tier_detect', tier, ok: true, status: r.status }).catch(()=>{});
      return tier;
    } else if (r.unauthorized) {
      // quarantine the currently-active key (best-effort) so rotation skips it
      const key = (typeof jupCurrentApiKey === 'function') ? jupCurrentApiKey() : (process.env.JUP_API_KEY || process.env.PRO_API_KEY || null);
      if (key) quarantineKey(key, `tier_probe=${tier}`);
      await writeDoctorLog({ type: 'jup_tier_probe_fail', tier, status: r.status }).catch(()=>{});
    }
  }
  log('[RATE:JUP] ❌ No valid Jupiter tier detected — check API keys / plan');
  await writeDoctorLog({ type: 'jup_tier_detect', ok: false }).catch(()=>{});
  return null;
}

// Kick off auto-detect at module load (best-effort, non-blocking)
(async () => {
  try {
    const tier = await initJupiterTier();
    if (tier) log(`[RATE:JUP] 🌐 Active Jupiter tier → ${tier}`);
  } catch (e) {
    log('[RATE:JUP] tier-init error:', e?.message || e);
  }
})();

export async function withJupQuota(fn) {
  await takeGlobalToken();
  try {
    const out = await fn();
    const status = out?.status;
    if (typeof status === 'number') {
      if (status === 429) report429(out);
      else if (status >= 500) cooldownUntil = Math.max(cooldownUntil, Date.now() + jitter(1500));
    }
    // ────────────────────────────────────────────────────────────────
    // Jupiter auth-fail auto-rotation (Pro / Ultra tiers)
    // ────────────────────────────────────────────────────────────────
    if (status === 401 || status === 403) {
      log(`[RATE:JUP] ⚠️ Unauthorized (${status}) — capturing response body (RL_AUTO_ROTATE_401=${process.env.RL_AUTO_ROTATE_401})`);

      (async () => {
        try {
          if (out && typeof out.text === 'function') {
            const raw = await out.text();
            writeDoctorLog({ type:'jup_unauthorized_body', status, body: raw }).catch(()=>{});
            log(`[RATE:JUP] response body (text): ${raw.slice ? raw.slice(0,2000) : String(raw)}`);
          } else if (out && typeof out.json === 'function') {
            const j = await out.json();
            writeDoctorLog({ type:'jup_unauthorized_body', status, body: j }).catch(()=>{});
            log(`[RATE:JUP] response body (json): ${JSON.stringify(j).slice(0,2000)}`);
          } else if (out && typeof out === 'object') {
            writeDoctorLog({ type:'jup_unauthorized_body', status, body: out }).catch(()=>{});
            log(`[RATE:JUP] response object: ${JSON.stringify(out).slice(0,2000)}`);
          } else {
            writeDoctorLog({ type:'jup_unauthorized_body', status, body: String(out) }).catch(()=>{});
          }
        } catch (err) {
          try { writeDoctorLog({ type:'jup_unauthorized_body_error', status, err:String(err?.message||err) }); } catch {}
          log(`[RATE:JUP] failed to read unauthorized response body: ${err?.message || err}`);
        }
      })();

      // Rotate only if auto-rotation is enabled
      if ((status === 401 && process.env.RL_AUTO_ROTATE_401 === 'true') ||
          (status === 403 && process.env.RL_AUTO_ROTATE_403 === 'true')) {
        try {
          if (typeof jupRotateKey === 'function') {
            jupRotateKey();
            log(`[RATE:JUP] 🔁 Rotated Jupiter API key → new index=${typeof _jupKeyIndex !== 'undefined' ? _jupKeyIndex : 'unknown'}`);
          }
        } catch (err) {
          log(`[RATE:JUP] rotation error: ${err?.message || err}`);
        }
        const authFailMs = Number(process.env.RL_COOLDOWN_ON_AUTHFAIL_MS || 15000);
        if (typeof report429 === 'function') report429(authFailMs);
        else cooldownUntil = Math.max(cooldownUntil, Date.now() + authFailMs);
      } else {
        const smallMs = Number(process.env.RL_COOLDOWN_ON_AUTHFAIL_MS || 5000);
        report429(smallMs);
      }

      throw new Error(`Jupiter API key unauthorized (${status})`);
    }

    return out;
  } catch (e) {
    const msg = String(e?.message || e || '');
    if (/429|Too Many Requests|rate ?limit|ECONN|ENOTFOUND|ETIMEDOUT|timeout/i.test(msg)) {
      // on JUP 429s try rotating key (best-effort) then apply global backoff
      try { if (JUP_API_KEYS.length > 1) jupRotateKey(); } catch {}
      report429(6000);
    }
    throw e;
  } finally {
    inFlight = Math.max(0, inFlight - 1);
  }
}

export async function withJupQuotaForMint(mint, fn) {
  await waitMintGate(mint);
  return withJupQuota(fn);
}

// jup429Hook (integration point)
export function jup429Hook(delayMs, res /* optional Response */) {
  const ra      = res ? parseRetryAfterMs(res) : 0;
  const envDefault = Number(process.env.JUP_429_BACKOFF_MS ?? process.env.HTTP_COOLDOWN_JUP_MS ?? 300000);
  const ms      = ra || Math.max(1000, Number(delayMs) || envDefault);
  // rotate key on explicit hook call (caller may pass ms=0 to just rotate)
  try { if (JUP_API_KEYS.length > 1) jupRotateKey(); } catch {}
  report429(ms);
}

// -------------------- optional lanes (adaptive decay) ---------------------
function makeLane(name, { baseQpm = 60, burst = 6, maxConcurrency = 2, cooldownMs = 15000 } = {}) {
  let laneTokens        = Math.max(0, burst | 0);
  let laneLastRefill    = Date.now();
  let laneInFlight      = 0;
  let laneCooldownUntil = 0;
  let laneStrikes       = 0;
  let laneLastStrikeAt  = 0;

  const BASE_QPM = Number(baseQpm) || 60;
  let currentQpm = BASE_QPM;

  function laneRefill() {
    const nowTs = Date.now();
    if (laneTokens > burst) laneTokens = burst;
    if (!Number.isFinite(currentQpm) || currentQpm <= 0) {
      laneTokens     = burst;
      laneLastRefill = nowTs;
      return;
    }
    const dt         = Math.max(0, nowTs - laneLastRefill);
    laneTokens       = Math.min(burst, laneTokens + (currentQpm / 60000) * dt);
    laneLastRefill   = nowTs;

    // gentle recovery
    try {
      if (nowTs - laneLastStrikeAt > RECOVERY_INTERVAL_MS && currentQpm < BASE_QPM) {
        const delta = Math.max(1, Math.round((BASE_QPM - currentQpm) * 0.10));
        currentQpm = Math.min(BASE_QPM, currentQpm + delta);
        writeDoctorLog({ type:'lane_recover', lane:name, currentQpm, baseQpm:BASE_QPM }).catch(() => {});
        log(`[RATE:${name}] recovering QPM → ${currentQpm} (base ${BASE_QPM})`);
      }
    } catch {}
  }

  function laneCooling() { return Date.now() < laneCooldownUntil; }

  function laneReport429(msOrRes) {
    const nowTs          = Date.now();
    const base           = typeof msOrRes === 'number' ? Math.max(0, msOrRes) : cooldownMs;
    laneStrikes          = (nowTs - laneLastStrikeAt < 20000) ? Math.min(laneStrikes + 1, 12) : 1;
    laneLastStrikeAt     = nowTs;

    const decayed       = Math.max(Math.round(currentQpm * DECAY_FACTOR), Math.round(BASE_QPM * DECAY_FLOOR_PCT));
    const prev          = currentQpm;
    currentQpm          = Math.max(decayed, 1);

    const backoff       = Math.max(base, Math.floor(base * Math.pow(2, laneStrikes-1)));
    laneCooldownUntil   = Math.max(laneCooldownUntil, nowTs + backoff);

    const entry = {
      type: 'lane_429',
      lane: name,
      prevQpm: prev,
      newQpm: currentQpm,
      baseQpm: BASE_QPM,
      floorPct: DECAY_FLOOR_PCT,
      strikes: laneStrikes,
      backoffMs: backoff,
      coolingUntil: laneCooldownUntil,
    };
    writeDoctorLog(entry).catch(() => {});
    log(`[RATE:${name}] 429 ⇒ decay ${prev} → ${currentQpm}, cooldown +${backoff}ms`);
  }

  async function laneTake() {
    for (;;) {
      laneRefill();
      if (laneCooling()) { await sleep(200); continue; }
      if (laneInFlight >= maxConcurrency) { await sleep(10); continue; }
      if (laneTokens >= 1) {
        laneTokens -= 1;
        laneInFlight += 1;
        return;
      }
      await sleep(25);
    }
  }

  function laneDone() { laneInFlight = Math.max(0, laneInFlight - 1); }

  function laneStatus() {
    return {
      name,
      tokens: Math.max(0, Math.floor(laneTokens)),
      burst,
      baseQpm: BASE_QPM,
      currentQpm,
      qpmFloor: Math.round(BASE_QPM * DECAY_FLOOR_PCT),
      inFlight: laneInFlight,
      coolingMs: Math.max(0, laneCooldownUntil - Date.now()),
      strikes: laneStrikes,
    };
  }

  async function withLaneQuota(fn) {
    await laneTake();
    try {
      const out = await fn();
      const st  = out?.status;
      if (typeof st === 'number') {
        if (st === 429) laneReport429(out);
        else if (st >= 500) laneCooldownUntil = Math.max(laneCooldownUntil, Date.now() + 1500);
      }
      return out;
    } catch (e) {
      const msg = String(e?.message || e || '');
      if (/429|Too Many Requests|rate ?limit|ECONN|ENOTFOUND|ETIMEDOUT|timeout/i.test(msg)) {
        laneReport429(cooldownMs);
      }
      throw e;
    } finally {
      laneDone();
    }
  }

  return { withLaneQuota, laneReport429, laneCooling, laneStatus };
}

// -------------------- instantiate lanes (JITO / DEX / HELIUS) ----------------
const JITO_QPM        = num(process.env.JITO_QPM,        300);
const JITO_BURST      = num(process.env.JITO_BURST,      10);
const JITO_MAXC       = num(process.env.JITO_MAX_CONCURRENCY, 2);
const JITO_CD_MS      = num(process.env.JITO_COOLDOWN_MS, 15000);
const _jitoLane       = makeLane('JITO', { baseQpm:JITO_QPM, burst:JITO_BURST, maxConcurrency:JITO_MAXC, cooldownMs:JITO_CD_MS });

const DS_QPM          = num(process.env.DS_QPM,        30);
const DS_BURST        = num(process.env.DS_BURST,      3);
const DS_MAXC         = num(process.env.DS_MAX_CONCURRENCY, 1);
const DS_CD_MS        = num(process.env.DS_COOLDOWN_MS ?? process.env.DS_BACKOFF_429_MS, 60000);
const _dexLane        = makeLane('DEX', { baseQpm:DS_QPM, burst:DS_BURST, maxConcurrency:DS_MAXC, cooldownMs:DS_CD_MS });

const HELIUS_QPM      = num(process.env.HELIUS_QPM,      180);
const HELIUS_BURST    = num(process.env.HELIUS_BURST,    8);
const HELIUS_MAXC     = num(process.env.HELIUS_MAX_CONCURRENCY, 4);
const HELIUS_CD_MS    = num(process.env.HELIUS_COOLDOWN_MS, 30000);
const _heliusLane     = makeLane('HELIUS', { baseQpm:HELIUS_QPM, burst:HELIUS_BURST, maxConcurrency:HELIUS_MAXC, cooldownMs:HELIUS_CD_MS });

// lane exports
export async function withJitoQuota(fn)    { return _jitoLane.withLaneQuota(fn); }
export function jitoReport429(msOrRes)     { return _jitoLane.laneReport429(msOrRes); }
export function isJitoCooling()             { return _jitoLane.laneCooling(); }
export function jitoQuotaStatus()           { return _jitoLane.laneStatus(); }

export async function withDexQuota(fn)     { return _dexLane.withLaneQuota(fn); }
export function dexReport429(msOrRes)      { return _dexLane.laneReport429(msOrRes); }
export function isDexCooling()             { return _dexLane.laneCooling(); }
export function dexQuotaStatus()           { return _dexLane.laneStatus(); }

export async function withHeliusQuota(fn)  { return _heliusLane.withLaneQuota(fn); }
export function heliusReport429(msOrRes)   { return _heliusLane.laneReport429(msOrRes); }
export function isHeliusCooling()           { return _heliusLane.laneCooling(); }
export function heliusQuotaStatus()         { return _heliusLane.laneStatus(); }

// ----------------------------- snapshots ----------------------------------
export function quotaSnapshot() {
  return {
    jup       : jupQuotaStatus(),
    jito      : jitoQuotaStatus(),
    dex       : dexQuotaStatus(),
    helius    : heliusQuotaStatus(),
    quarantined: listQuarantined().length,
    strikes    : listSellStrikes().length,
  };
}

// telemetry snapshot writes an enriched snapshot to doctor.log
export async function telemetrySnapshot() {
  const snap = telemetrySnapshotSyncSafe();
  try { await writeDoctorLog({ type:'telemetry_snapshot', snapshot:snap }); } catch (e) {}
  return snap;
}

export function telemetrySnapshotSyncSafe() {
  try {
    return {
      snapshotAt          : new Date().toISOString(),
      quotas              : quotaSnapshot(),
      quarantinedList     : listQuarantined(),
      strikesList         : listSellStrikes(),
      mintGatesCount      : mintCooldowns.size,
      process             : { pid: process.pid, node: process.version },
      recentDoctorTelemetry: (globalThis.__doctorTelemetryBuf || []).slice(-20),
    };
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

export function __resetRateLimiters() {
  // JUP core
  cooldownUntil    = 0;
  strikeCount      = 0;
  tokens           = Math.max(0, burstNow());
  lastRefill        = Date.now();
  inFlight         = 0;
  mintCooldowns.clear();
  _STRIKES         = {};
  _rl_saveStrikes();
  _QUAR            = {};
  _rl_saveQuar();
  _mintQuoteUntil.clear();
  // Lanes reset: easiest is process restart or adjust env values
}

// --------------------------- auto telemetry reporter -----------------------
const TELEMETRY_PERIOD_MS = Number(process.env.RL_TELEMETRY_MS ?? 30_000);
let __telemetryTimer = null;
function startTelemetryReporter() {
  if (!TELEMETRY_PERIOD_MS || TELEMETRY_PERIOD_MS <= 0) return;
  if (__telemetryTimer) return;
  try {
    __telemetryTimer = setInterval(async () => {
      try { await telemetrySnapshot(); } catch (e) {}
    }, TELEMETRY_PERIOD_MS);
    if (typeof __telemetryTimer.unref === 'function') __telemetryTimer.unref();
    log(`[RATE] telemetry reporter started (${TELEMETRY_PERIOD_MS}ms)`);
  } catch (e) {
    log(`[RATE] telemetry reporter failed to start: ${e?.message || e}`);
  }
}
// Start by default unless explicitly disabled
if (String(process.env.RL_TELEMETRY_DISABLED ?? '0') !== '1') startTelemetryReporter();

// --------------------------- debug / status helpers --------------------------
export function debugDump() {
  return {
    jup: jupQuotaStatus(),
    jito: jitoQuotaStatus(),
    dex: dexQuotaStatus(),
    helius: heliusQuotaStatus(),
    tokens,
    inFlight,
    cooldownUntil,
    strikeCount,
    lastStrikeAt,
    mintGates: Array.from(mintCooldowns.entries()).slice(0,40),
  };
}

// -----------------------------------------------------------------------------
// 👾 Compatibility + bridge exports for Jupiter / Jito / pnlTracker
// -----------------------------------------------------------------------------
export const getGlobalLimiterStatus = quotaSnapshot;
export const limiterSnapshot       = quotaSnapshot;
export const quotaStatus           = quotaSnapshot;
export const globalLimiterStatus   = quotaSnapshot;
export { probeJupiterAuth };

// ──────────────────────────────
// Warm-up Controller (silent prefill)
// ──────────────────────────────
export async function warmupRateLimiters() {
  console.log('[RATE] 🧊 Performing one-time warm-up of all lanes (8 tokens each)');
  try {
    if (globalThis.rateLimiters) {
      for (const [lane, rl] of Object.entries(globalThis.rateLimiters)) {
        rl.tokens = 8;
        rl.strikes = 0;
        rl.coolingMs = 0;
      }
      console.log('[RATE] ✅ Warm-up complete.');
    } else {
      console.log('[RATE] ⚠️ No rate limiter registry found; skipped.');
    }
    globalThis.__rateLimiterWarmed = true;
  } catch (e) {
    console.error('[RATE] Warm-up error:', e);
  }
}
