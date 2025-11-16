// File: bot/utils/rateLimiters.mjs
// Purpose: Rate-limiter + per-mint cooldowns + sell-quarantine.
//
// 2025-10 production patch — merged features:
//   - Adaptive decay on repeated 429s with floor at 50 % (per-lane & global JUP).
//   - Multi-key rotation support for RPC / Jupiter lanes via JUP_API_KEYS and helpers.
//   - Method-specific lanes (JUP, HELIUS, DEX, JITO).
//   - Modern quarantine logging (structured JSON lines to data/doctor.log).
//   - Telemetry snapshot support (telemetrySnapshot()).
//   - Verbose logging with [RATE] tag and inline comments.
//   - Uses fs.promises for async logging where possible.
//   - Auto telemetry reporter every 30 s (non-blocking).
//   - Respect provider guidelines (burst / sliding window / multi-key).
//   - Fully dynamic Pro ↔ Ultra selection by default (ULTRA_ENABLED on unless explicitly false).
//
// ------------------------------------------------------------------------------

import dotenv from 'dotenv'
dotenv.config()

import { log as _log } from './logger.mjs'
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { fileURLToPath } from 'url'
import os from 'os'

const log = (...a) => (_log ? _log(...a) : console.log(...a))

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '..', '..')

// --------------------------- persistence paths ------------------------------
const DATA_DIR = path.join(ROOT, 'data')
try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch {}
const STRIKES_FILE = path.join(DATA_DIR, 'sellStrikes.json')
const QUAR_FILE    = path.join(DATA_DIR, 'sellQuarantine.json')
const DOCTOR_LOG   = path.join(DATA_DIR, 'doctor.log') // unified structured log

// --------------------------- helpers for JSON persistence ------------------
function safeReadJsonSync(fp, fb = {}) {
  try {
    return JSON.parse(fs.readFileSync(fp, 'utf8') || 'null') || fb
  } catch {
    return fb
  }
}

function safeWriteJsonSync(fp, obj) {
  try { fs.writeFileSync(fp, JSON.stringify(obj, null, 2)) } catch (e) { /* best-effort */ }
}

// --------------------------- persisted state -------------------------------
let _STRIKES = safeReadJsonSync(STRIKES_FILE, {})
let _QUAR    = safeReadJsonSync(QUAR_FILE, {})

function persistStrikes() { try { fs.writeFileSync(STRIKES_FILE, JSON.stringify(_STRIKES, null, 2)) } catch {} }
function persistQuar()    { try { fs.writeFileSync(QUAR_FILE, JSON.stringify(_QUAR, null, 2)) } catch {} }

// --------------------------- env knobs -------------------------------------
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d }

// Global (JUP core)
const ENV_QPM = num(
  process.env.GLOBAL_QPM ?? process.env.JUP_QPM ??
  (process.env.JUP_GLOBAL_RPS ? Number(process.env.JUP_GLOBAL_RPS) * 60 : undefined),
  50
)
const ENV_BURST = num(process.env.GLOBAL_BURST ?? process.env.JUP_BURST, 10)
const ENV_CONC  = num(process.env.GLOBAL_MAX_CONCURRENCY ?? process.env.JUP_MAX_CONCURRENCY, 4)

// ============================================================================
// 🧭 Pro ↔ Ultra selection — fully dynamic and enabled by default
// ============================================================================
const ULTRA_ENABLED_BY_DEFAULT = true
const useUltraEnv = process.env.ULTRA_ENABLED
const useUltra =
  typeof useUltraEnv === 'undefined' || useUltraEnv === null
    ? ULTRA_ENABLED_BY_DEFAULT
    : String(useUltraEnv).toLowerCase() !== 'false'

if (!useUltra)
  console.log('[RATE:JUP] Ultra lane disabled by env (Pro-only mode forced)')
else
  console.log('[RATE:JUP] Ultra lane allowed (dynamic Pro↔Ultra selection enabled)')

// ---------------------- Force-correct Jupiter header builder ----------------
export function getJupProHeaders() {
  return {
    accept: process.env.JUP_ACCEPT || 'application/json',
    [process.env.JUP_AUTH_HEADER || 'x-api-key']:
      process.env.PRO_API_KEY || process.env.JUP_API_KEY || '',
    'User-Agent': process.env.JUP_USER_AGENT || 'solana-sniper-bot/1.0',
  }
}

// ------------------ MULTI-KEY ROTATION (Jupiter / RPC) ----------------------
let JUP_API_KEYS = []
try {
  if (process.env.JUP_API_KEYS) {
    try {
      JUP_API_KEYS = JSON.parse(process.env.JUP_API_KEYS)
    } catch {
      JUP_API_KEYS = String(process.env.JUP_API_KEYS)
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    }
  }
} catch { JUP_API_KEYS = [] }

if (!JUP_API_KEYS.length && process.env.JUP_API_KEY)
  JUP_API_KEYS = [String(process.env.JUP_API_KEY).trim()]

// rotation state (in-memory)
let _jupKeyIndex = 0

// next key round-robin
export function jupNextApiKey() {
  if (!Array.isArray(JUP_API_KEYS) || JUP_API_KEYS.length === 0) return null
  _jupKeyIndex = (_jupKeyIndex + 1) % JUP_API_KEYS.length
  return JUP_API_KEYS[_jupKeyIndex]
}

// current key getter (legacy compat)
function legacyJupCurrentApiKey() {
  if (!Array.isArray(JUP_API_KEYS) || JUP_API_KEYS.length === 0) return null
  return JUP_API_KEYS[_jupKeyIndex % JUP_API_KEYS.length] || null
}

// rotate key (legacy behavior)
function legacyJupRotateKey() {
  if (!Array.isArray(JUP_API_KEYS) || JUP_API_KEYS.length <= 1)
    return legacyJupCurrentApiKey()
  _jupKeyIndex = (_jupKeyIndex + 1) % JUP_API_KEYS.length
  const k = legacyJupCurrentApiKey()
  writeDoctorLog({
    type: 'jup_key_rotate',
    newIndex: _jupKeyIndex,
    keyMasked: k ? `${k.slice(0, 6)}…` : null,
  }).catch(() => {})
  log(`[RATE] rotated JUP API key → index=${_jupKeyIndex}`)
  return k
}

// --------------------------- Quarantine knobs -------------------------------
const QUARANTINE_STRIKES = Number(
  process.env.MAX_SELL_ATTEMPTS_TOTAL ??
  process.env.AUTOSELL_STRIKES_FOR_QUARANTINE ?? 3
)
const QUARANTINE_TTL_MS = (() => {
  const forever =
    String(process.env.PARK_DEAD_FOREVER ??
           process.env.AUTOSELL_QUARANTINE_FOREVER ?? 'false')
      .toLowerCase() === 'true'
  if (forever) return 0
  const ttlMin = Number(process.env.SELL_DEAD_TTL_MIN ?? 60)
  return Number(process.env.AUTOSELL_QUARANTINE_MS ?? ttlMin * 60_000)
})()

// ---------------------- Mint backoff & timing defaults ---------------------
const ENV_M_NO_ROUTE_MS        = num(process.env.GLOBAL_MINT_BACKOFF_NO_ROUTE_MS ?? process.env.JUP_MINT_BACKOFF_NO_ROUTE_MS, 2500)
const ENV_M_NOT_TRADABLE_MS    = num(process.env.GLOBAL_MINT_BACKOFF_NOT_TRADABLE_MS ?? process.env.JUP_MINT_BACKOFF_NOT_TRADABLE_MS, 8000)
const ENV_M_SELL_ROUTE_WAIT_MS = num(process.env.GLOBAL_MINT_BACKOFF_SELL_ROUTE_MS ?? process.env.JUP_MINT_BACKOFF_SELL_ROUTE_MS, 4000)
const ENV_M_MAX_COOL_MS        = num(process.env.GLOBAL_MINT_BACKOFF_MAX_MS ?? process.env.JUP_MINT_BACKOFF_MAX_MS, 60000)
const QUOTE_DEDUPE_MS          = Number(process.env.QUOTE_DEDUPE_MS ?? 60000)

// -------------------------- Adaptive decay policy --------------------------
const DECAY_FACTOR         = Number(process.env.RL_DECAY_FACTOR ?? 0.75)
const DECAY_FLOOR_PCT      = Number(process.env.RL_DECAY_FLOOR_PCT ?? 50) / 100
const RECOVERY_INTERVAL_MS = Number(process.env.RL_RECOVERY_MS ?? 60_000)

// --------------------------- Globals for bucket -----------------------------
let tokens       = Math.max(0, ENV_BURST | 0)
let lastRefill   = Date.now()
let inFlight     = 0
let cooldownUntil = 0
let strikeCount   = 0
let lastStrikeAt  = 0

const mintCooldowns   = new Map()
const _mintQuoteUntil = new Map()

// --------------------------- Helpers & jitter ------------------------------
const sleep = ms => new Promise(r => setTimeout(r, ms))
const now   = () => Date.now()

function jitter(msVal, perc = 0.12) {
  const base = Math.max(0, Number(msVal) || 0)
  const d = Math.floor(base * perc)
  const j = Math.floor(Math.random() * (d + 1))
  return base + (Math.random() < 0.5 ? -j : j)
}
function clampMs(msVal, maxMs = ENV_M_MAX_COOL_MS) {
  const n = Math.max(0, Number(msVal) || 0)
  return Math.min(n, maxMs)
}

function parseRetryAfterMs(res) {
  try {
    const getter = res?.headers?.get?.bind(res?.headers)
    const h = getter ? getter('retry-after') : null
    if (!h) return 0
    const secs = Number(h)
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000)
    const when = Date.parse(h)
    if (Number.isFinite(when)) return Math.max(0, when - Date.now())
  } catch {}
  return 0
}

// ---------------------- Structured doctor logging --------------------------
async function writeDoctorLog(obj) {
  const line = JSON.stringify({ ts: new Date().toISOString(), host: os.hostname(), ...obj }) + '\n'
  try { await fsp.appendFile(DOCTOR_LOG, line) }
  catch { try { fs.appendFileSync(DOCTOR_LOG, line) } catch {} }
}

function writeDoctorLogSync(obj) {
  const line = JSON.stringify({ ts: new Date().toISOString(), host: os.hostname(), ...obj }) + '\n'
  try { fs.appendFileSync(DOCTOR_LOG, line) } catch {}
}

// ---------- strike / quarantine helpers (modernised logging) ----------
function _rl_saveStrikes() { try { fs.writeFileSync(STRIKES_FILE, JSON.stringify(_STRIKES, null, 2)) } catch {} }
function _rl_saveQuar()    { try { fs.writeFileSync(QUAR_FILE,   JSON.stringify(_QUAR, null, 2)) } catch {} }

function _rl_bumpStrike(mint) {
  if (!mint) return 0
  _STRIKES[mint] = (_STRIKES[mint] || 0) + 1
  _rl_saveStrikes()
  const entry = { type: 'strike_bump', mint, strikes: _STRIKES[mint] }
  writeDoctorLog(entry).catch(() => {})
  return _STRIKES[mint]
}

function _rl_quarantine(mint, ttlMs, reason = 'QUARANTINE') {
  if (!mint) return
  const forever =
    String(process.env.AUTOSELL_QUARANTINE_FOREVER ??
           process.env.PARK_DEAD_FOREVER ?? 'false').toLowerCase() === 'true' ||
    (Number(ttlMs) || 0) <= 0

  _QUAR[mint] = forever
    ? -1
    : (Date.now() + Math.max(0, Number(ttlMs) || 0))

  _rl_saveQuar()

  const ev = {
    type: 'quarantine',
    mint,
    forever,
    ttlMs: forever ? null : Number(ttlMs) || 0,
    reason,
    snapshot: telemetrySnapshotSyncSafe(),
  }
  writeDoctorLog(ev).catch(() => {})
  try {
    mintSetCooldown(mint, forever ? 365 * 24 * 60 * 60 * 1000 : Number(ttlMs) || 0)
  } catch {}
  log(`[RATE] ${reason}: ${mint} ⇒ ${forever ? 'PERMANENT' : `cool ${(ttlMs / 60000).toFixed(1)}m`}`)
}

// --------------------------- query helpers --------------------------------
function _rl_isQuarantined(mint) {
  if (!mint) return false
  const v = _QUAR[mint]
  if (v === -1) return true
  if (typeof v === 'number' && v > Date.now()) return true
  if (typeof v === 'number' && v <= Date.now()) {
    delete _QUAR[mint]
    _rl_saveQuar()
  }
  return false
}

// --------------------------- env & runtime helpers --------------------------
function disabledNow() {
  const v = (globalThis?.strategyOverrides?.JUP_DISABLE_QUOTA ??
             process.env.GLOBAL_DISABLE_QUOTA ??
             process.env.JUP_DISABLE_QUOTA ??
             'false')
  return String(v).toLowerCase() === 'true'
}
function qpmNow() {
  const v = Number(globalThis?.strategyOverrides?.GLOBAL_QPM ??
                   globalThis?.strategyOverrides?.JUP_QPM)
  return Number.isFinite(v) ? v : ENV_QPM
}
function burstNow() {
  const v = Number(globalThis?.strategyOverrides?.GLOBAL_BURST ??
                   globalThis?.strategyOverrides?.JUP_BURST)
  return Number.isFinite(v) ? v : ENV_BURST
}
function maxConcNow() {
  const v = Number(globalThis?.strategyOverrides?.GLOBAL_MAX_CONCURRENCY ??
                   globalThis?.strategyOverrides?.JUP_MAX_CONCURRENCY)
  return Number.isFinite(v) ? v : ENV_CONC
}

// --------------------------- Jupiter Auth Probe ----------------------------
// PATCH: unified Pro ↔ Ultra auth check with key-quarantine awareness.
import { getJupBaseUrl, getJupHeaders } from './env.mjs'
import fetch from 'node-fetch'

// Build resilient headers (Pro / Ultra)
function makeJupHeaders(tier = 'PRO') {
  const envHeaders = typeof getJupHeaders === 'function'
    ? getJupHeaders(tier)
    : {
        accept: 'application/json',
        'user-agent': 'solana-sniper-bot/1.0',
      }

  // PATCH: prefer active rotated key if available
  const activeKey =
    (typeof jupCurrentApiKey === 'function' ? jupCurrentApiKey() : null) ||
    process.env.JUP_API_KEY ||
    process.env.PRO_API_KEY ||
    process.env.ULTRA_API_KEY || ''

  const hdrs = { ...envHeaders }
  if (activeKey) {
    hdrs['x-api-key'] = activeKey
    hdrs['X-API-KEY'] = activeKey
  } else if (process.env.NODE_ENV !== 'production') {
    log('[RATE:JUP] ⚠️ makeJupHeaders: no active Jupiter API key found')
  }
  return hdrs
}

// PATCH: probe endpoint for active key validation
async function probeJupiterAuth({ tier = 'PRO', timeout = 5000 } = {}) {
  try {
    const base =
      typeof getJupBaseUrl === 'function'
        ? getJupBaseUrl(tier)
        : process.env.JUP_BASE_URL || 'https://api.jup.ag'

    const headers = makeJupHeaders(tier)

    let url
    if (String(tier || '').toUpperCase() === 'PRO') {
      const qpath = process.env.JUP_QUOTE_PATH || '/swap/v1/quote'
      url = `${base.replace(/\/$/, '')}${qpath}?inputMint=So11111111111111111111111111111111111111112&outputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&amount=1000`
    } else {
      const spath = process.env.ULTRA_SEARCH_PATH || '/ultra/v1/search'
      url = `${base.replace(/\/$/, '')}${spath}?q=SOL&limit=1`
    }

    const res = await fetch(url, { headers, timeout })
    const status = res.status
    if (status === 200) return { ok: true, status }
    if (status === 401) return { ok: false, unauthorized: true, status }
    return { ok: false, status }
  } catch (e) {
    return { ok: false, error: e.message || String(e) }
  }
}

// ---------------------- Jupiter key quarantine system ----------------------
// PATCH: ensures 401 keys are isolated from rotation until cooldown expires.
const jupKeyQuarantine = new Map() // key → expiresAt
const JUP_KEY_QUAR_MS = Number(process.env.RL_KEY_QUAR_MS ?? 5 * 60_000)

function isKeyQuarantined(key) {
  if (!key) return false
  const exp = jupKeyQuarantine.get(key)
  if (!exp) return false
  if (Date.now() > exp) {
    jupKeyQuarantine.delete(key)
    return false
  }
  return true
}

function quarantineKey(key, reason = 'authfail') {
  if (!key) return
  const exp = Date.now() + JUP_KEY_QUAR_MS
  jupKeyQuarantine.set(key, exp)
  log(`[RATE:JUP] 🔒 Quarantined key ${key.slice(0, 6)}… for ${(JUP_KEY_QUAR_MS / 60000).toFixed(1)} min (${reason})`)
  writeDoctorLog({
    type: 'jup_key_quarantine',
    keyMasked: `${key.slice(0, 6)}...`,
    reason,
    until: new Date(exp).toISOString(),
  }).catch(() => {})
}

// -------------------- Patched key-handling bridges -------------------------
const _origJupCurrent = typeof legacyJupCurrentApiKey === 'function'
  ? legacyJupCurrentApiKey
  : null
const _origJupRotate = typeof legacyJupRotateKey === 'function'
  ? legacyJupRotateKey
  : null

export function jupCurrentApiKeyPatched() {
  let key = _origJupCurrent ? _origJupCurrent() : null
  if (key && !isKeyQuarantined(key)) return key
  if (Array.isArray(JUP_API_KEYS) && JUP_API_KEYS.length) {
    for (const k of JUP_API_KEYS) if (!isKeyQuarantined(k)) return k
  }
  const envKey = process.env.JUP_API_KEY ||
                 process.env.PRO_API_KEY ||
                 process.env.ULTRA_API_KEY || null
  if (envKey && !isKeyQuarantined(envKey)) return envKey
  return key
}
export const jupCurrentApiKey = jupCurrentApiKeyPatched

function jupRotateKeyPatched() {
  let k = _origJupRotate ? _origJupRotate() : null
  if (k && !isKeyQuarantined(k)) return k
  if (Array.isArray(JUP_API_KEYS) && JUP_API_KEYS.length) {
    for (const kk of JUP_API_KEYS) {
      if (!isKeyQuarantined(kk)) {
        try {
          const idx = JUP_API_KEYS.indexOf(kk)
          if (typeof idx === 'number' && idx >= 0) _jupKeyIndex = idx
        } catch {}
        return kk
      }
    }
  }
  const envKey = process.env.JUP_API_KEY ||
                 process.env.PRO_API_KEY ||
                 process.env.ULTRA_API_KEY || null
  if (envKey && !isKeyQuarantined(envKey)) return envKey
  return k
}
export const jupRotateKey = jupRotateKeyPatched

// -------------------- Jupiter tier auto-detect (Pro / Ultra) ----------------
// PATCH: runs async at load; updates env and logs telemetry.
export async function initJupiterTier() {
  const tiers = ['PRO', 'ULTRA']
  for (const tier of tiers) {
    const r = await probeJupiterAuth({ tier, timeout: 5000 })
    if (r.ok) {
      globalThis.__JUP_ACTIVE_TIER = tier
      process.env.JUP_TIER = tier
      log(`[RATE:JUP] ✅ Detected working Jupiter tier: ${tier}`)
      await writeDoctorLog({ type: 'jup_tier_detect', tier, ok: true, status: r.status }).catch(() => {})
      return tier
    } else if (r.unauthorized) {
      const key = typeof jupCurrentApiKey === 'function'
        ? jupCurrentApiKey()
        : (process.env.JUP_API_KEY || process.env.PRO_API_KEY || null)
      if (key) quarantineKey(key, `tier_probe=${tier}`)
      await writeDoctorLog({ type: 'jup_tier_probe_fail', tier, status: r.status }).catch(() => {})
    }
  }
  log('[RATE:JUP] ❌ No valid Jupiter tier detected — check API keys / plan')
  await writeDoctorLog({ type: 'jup_tier_detect', ok: false }).catch(() => {})
  return null
}

// Kick off auto-detect at module load (safe fire-and-forget)
;(async () => {
  try {
    const tier = await initJupiterTier()
    if (tier) log(`[RATE:JUP] 🌐 Active Jupiter tier → ${tier}`)
  } catch (e) {
    log('[RATE:JUP] tier-init error:', e?.message || e)
  }
})()

// --------------------------- Jupiter quota execution -----------------------
// PATCH: Central function controlling rate-tokens, key rotation & cooldown
export async function withJupQuota(fn) {
  await takeGlobalToken()
  try {
    const out = await fn()
    const status = out?.status

    if (typeof status === 'number') {
      if (status === 429) report429(out)
      else if (status >= 500)
        cooldownUntil = Math.max(cooldownUntil, Date.now() + jitter(1500))
    }

    // ────────────────────────────────────────────────────────────────
    // Jupiter auth-fail auto-rotation (Pro / Ultra tiers)
    // ────────────────────────────────────────────────────────────────
    if (status === 401 || status === 403) {
      log(`[RATE:JUP] ⚠️ Unauthorized (${status}) — capturing response body (RL_AUTO_ROTATE_401=${process.env.RL_AUTO_ROTATE_401})`)

      // PATCH: async body capture for doctor telemetry
      ;(async () => {
        try {
          if (out && typeof out.text === 'function') {
            const raw = await out.text()
            writeDoctorLog({ type: 'jup_unauthorized_body', status, body: raw }).catch(() => {})
            log(`[RATE:JUP] response body (text): ${raw.slice ? raw.slice(0, 2000) : String(raw)}`)
          } else if (out && typeof out.json === 'function') {
            const j = await out.json()
            writeDoctorLog({ type: 'jup_unauthorized_body', status, body: j }).catch(() => {})
            log(`[RATE:JUP] response body (json): ${JSON.stringify(j).slice(0, 2000)}`)
          } else if (out && typeof out === 'object') {
            writeDoctorLog({ type: 'jup_unauthorized_body', status, body: out }).catch(() => {})
            log(`[RATE:JUP] response object: ${JSON.stringify(out).slice(0, 2000)}`)
          } else {
            writeDoctorLog({ type: 'jup_unauthorized_body', status, body: String(out) }).catch(() => {})
          }
        } catch (err) {
          try {
            writeDoctorLog({ type: 'jup_unauthorized_body_error', status, err: String(err?.message || err) })
          } catch {}
          log(`[RATE:JUP] failed to read unauthorized response body: ${err?.message || err}`)
        }
      })()

      // Rotate only if auto-rotation is enabled
      if (
        (status === 401 && process.env.RL_AUTO_ROTATE_401 === 'true') ||
        (status === 403 && process.env.RL_AUTO_ROTATE_403 === 'true')
      ) {
        try {
          if (typeof jupRotateKey === 'function') {
            jupRotateKey()
            log(`[RATE:JUP] 🔁 Rotated Jupiter API key → new index=${typeof _jupKeyIndex !== 'undefined' ? _jupKeyIndex : 'unknown'}`)
          }
        } catch (err) {
          log(`[RATE:JUP] rotation error: ${err?.message || err}`)
        }
        const authFailMs = Number(process.env.RL_COOLDOWN_ON_AUTHFAIL_MS || 15000)
        if (typeof report429 === 'function') report429(authFailMs)
        else cooldownUntil = Math.max(cooldownUntil, Date.now() + authFailMs)
      } else {
        const smallMs = Number(process.env.RL_COOLDOWN_ON_AUTHFAIL_MS || 5000)
        report429(smallMs)
      }

      throw new Error(`Jupiter API key unauthorized (${status})`)
    }

    return out
  } catch (e) {
    const msg = String(e?.message || e || '')
    if (/429|Too Many Requests|rate ?limit|ECONN|ENOTFOUND|ETIMEDOUT|timeout/i.test(msg)) {
      // PATCH: on 429s, try rotating key (best-effort) then apply backoff
      try { if (JUP_API_KEYS.length > 1) jupRotateKey() } catch {}
      report429(6000)
    }
    throw e
  } finally {
    inFlight = Math.max(0, inFlight - 1)
  }
}

// PATCH: wrapper for per-mint quota (waits cooldown + runs withJupQuota)
export async function withJupQuotaForMint(mint, fn) {
  await waitMintGate(mint)
  return withJupQuota(fn)
}

// ---------------------- 429 backoff integration hook -----------------------
export function jup429Hook(delayMs, res /* optional Response */) {
  const ra = res ? parseRetryAfterMs(res) : 0
  const envDefault = Number(process.env.JUP_429_BACKOFF_MS ?? process.env.HTTP_COOLDOWN_JUP_MS ?? 300000)
  const ms = ra || Math.max(1000, Number(delayMs) || envDefault)

  // rotate key on explicit hook call (caller may pass ms=0 to just rotate)
  try { if (JUP_API_KEYS.length > 1) jupRotateKey() } catch {}
  report429(ms)
}

// ---------------------- per-mint backoff & quarantine ----------------------
function _getMintRow(mint) {
  const k = String(mint || '').trim()
  if (!k) return null
  let row = mintCooldowns.get(k)
  if (!row) {
    row = { until: 0, strikes: 0, lastAt: 0, lastReason: null }
    mintCooldowns.set(k, row)
  }
  return row
}

export function reportMintBackoff(mint, reason = 'DEFAULT', baseMs) {
  const row = _getMintRow(mint)
  if (!row) return

  const nowTs = Date.now()
  const base = clampMs(
    baseMs ??
      ({
        NO_ROUTE: ENV_M_NO_ROUTE_MS,
        NOT_TRADABLE: ENV_M_NOT_TRADABLE_MS,
        SELL_ROUTE_NOT_READY: ENV_M_SELL_ROUTE_WAIT_MS,
        DEFAULT: 2000,
      }[reason] ?? 2000)
  )

  if (nowTs - row.lastAt < 15000) row.strikes = Math.min(row.strikes + 1, 8)
  else row.strikes = 1

  row.lastAt = nowTs
  row.lastReason = reason

  const delta = Math.min(ENV_M_MAX_COOL_MS, base * Math.pow(1.8, row.strikes - 1))
  row.until = Math.max(row.until, nowTs + jitter(delta, 0.15))
  log(`[RATE] mint=${mint} reason=${reason} → cool ${Math.round(delta)}ms (strikes=${row.strikes})`)
}

export function reportNoRoute(mint, ms) {
  reportMintBackoff(mint, 'NO_ROUTE', ms)
  try {
    const strikes = _rl_bumpStrike(mint)
    if (strikes >= QUARANTINE_STRIKES) {
      _rl_quarantine(mint, QUARANTINE_TTL_MS, 'NO_ROUTE_QUARANTINE')
    }
  } catch {}
}

export function reportNotTradable(mint, ms) {
  reportMintBackoff(mint, 'NOT_TRADABLE', ms)
  try {
    const strikes = _rl_bumpStrike(mint)
    if (strikes >= QUARANTINE_STRIKES) {
      _rl_quarantine(mint, QUARANTINE_TTL_MS, 'NOT_TRADABLE_QUARANTINE')
    }
  } catch {}
}

export function reportSellRouteNotReady(mint, ms) {
  reportMintBackoff(mint, 'SELL_ROUTE_NOT_READY', ms)
}

export function isMintCooling(mint) {
  if (_rl_isQuarantined(mint)) return true
  const row = _getMintRow(mint)
  return !!row && Date.now() < row.until
}
export function isMintQuarantined(mint) { return _rl_isQuarantined(mint) }

export function mintCooldownRemainingMs(mint) {
  if (_rl_isQuarantined(mint)) return 9e15
  const row = _getMintRow(mint)
  if (!row) return 0
  return Math.max(0, row.until - Date.now())
}

export function mintSetCooldown(mint, ms = 5000) {
  const row = _getMintRow(mint)
  if (!row) return
  row.until = Math.max(row.until, Date.now() + clampMs(ms))
  row.lastAt = Date.now()
  row.lastReason = 'MANUAL'
}
export function mintClearCooldown(mint) {
  try {
    if (mint && _QUAR[mint] != null) {
      delete _QUAR[mint]
      _rl_saveQuar()
    }
  } catch {}
  const row = _getMintRow(mint)
  if (row) {
    row.until = 0
    row.strikes = 0
    row.lastReason = null
  }
}

// PATCH: diagnostic helper for dashboards / TG / UI
export function mintBackoffInfo(mint) {
  const row = _getMintRow(mint)
  if (!row)
    return {
      until: 0,
      remainingMs: 0,
      strikes: 0,
      lastReason: null,
      quarantined: _rl_isQuarantined(mint),
    }
  const remainingMs = Math.max(0, row.until - Date.now())
  return {
    until: row.until,
    remainingMs,
    strikes: row.strikes | 0,
    lastReason: row.lastReason || null,
    quarantined: _rl_isQuarantined(mint),
  }
}

// ----------------------------- dynamic rate lanes ----------------------------
// PATCH: each lane has independent QPM + strikes + adaptive decay.
const RATE_LANES = {}

function makeLane(name, baseQpm) {
  return {
    name,
    tokens: Math.floor(baseQpm / 60),
    burst: Math.floor(baseQpm / 12),
    baseQpm,
    currentQpm: baseQpm,
    qpmFloor: Math.floor(baseQpm * 0.5),
    inFlight: 0,
    strikes: 0,
    coolingMs: 0,
    last429At: 0,
  }
}

function getLane(name, baseQpm = 120) {
  if (!RATE_LANES[name]) RATE_LANES[name] = makeLane(name, baseQpm)
  return RATE_LANES[name]
}

// PATCH: handles 429s globally and per-lane with adaptive decay.
export function report429Host(name, ms = 6000) {
  const lane = getLane(name)
  const decay = 0.85 ** Math.min(lane.strikes + 1, 6)
  lane.currentQpm = Math.max(Math.floor(lane.currentQpm * decay), lane.qpmFloor)
  lane.strikes++
  lane.coolingMs = Math.max(lane.coolingMs, ms)
  lane.last429At = Date.now()
  cooldownUntil = Math.max(cooldownUntil, Date.now() + ms)
  log(`[RATE:${name}] 429 → cooldown ${ms} ms | QPM=${lane.currentQpm} | strikes=${lane.strikes}`)
  writeDoctorLog({
    type: 'rate_429',
    name,
    ms,
    qpm: lane.currentQpm,
    strikes: lane.strikes,
    at: Date.now(),
  }).catch(() => {})
}

// PATCH: single global reporter (for Jupiter etc.)
export function report429(ms = 6000) {
  report429Host('JUP', ms)
}

// ----------------------------- telemetry & snapshot --------------------------
export function telemetrySnapshot() {
  const now = Date.now()
  return {
    ts: now,
    cooldownRemainingMs: Math.max(0, cooldownUntil - now),
    lanes: Object.fromEntries(
      Object.entries(RATE_LANES).map(([k, v]) => [
        k,
        {
          tokens: v.tokens,
          burst: v.burst,
          baseQpm: v.baseQpm,
          currentQpm: v.currentQpm,
          strikes: v.strikes,
          coolingMs: v.coolingMs,
          inFlight: v.inFlight,
        },
      ])
    ),
    inflight: inFlight,
  }
}

// PATCH: safe snapshot for logs (non-throwing)
function telemetrySnapshotSyncSafe() {
  try { return telemetrySnapshot() } catch { return { ts: Date.now(), err: 'telemetry_snapshot_failed' } }
}

// periodic reporter
;(async () => {
  if (globalThis.__RATE_TELEMETRY_STARTED) return
  globalThis.__RATE_TELEMETRY_STARTED = true
  const interval = Number(process.env.RATE_TELEMETRY_INTERVAL_MS || 30000)
  log(`[DEBUG] [RATE] telemetry reporter started (${interval} ms)`)
  setInterval(() => {
    try {
      const snap = telemetrySnapshot()
      writeDoctorLog({ type: 'rate_telemetry', snapshot: snap }).catch(() => {})
    } catch {}
  }, interval)
})()

// ----------------------------- warm-up & exports -----------------------------
// PATCH: ensures default lanes exist for major services.
;['JUP', 'HELIUS', 'SYNDICA', 'DEX', 'JITO'].forEach(n => getLane(n, ENV_QPM))

export function jupQuotaStatus() {
  const lane = getLane('JUP')
  return {
    name: 'JUP',
    tokens: lane.tokens,
    burst: lane.burst,
    baseQpm: lane.baseQpm,
    currentQpm: lane.currentQpm,
    qpmFloor: lane.qpmFloor,
    inFlight: lane.inFlight,
    coolingMs: lane.coolingMs,
    strikes: lane.strikes,
  }
}

// -----------------------------------------------------------------------------
// Global helper for legacy Jupiter quota (safe wrapper around lane system)
// -----------------------------------------------------------------------------
async function takeGlobalToken() {
  const lane = getLane('JUP')
  // ensure at least one token exists at startup
  if (lane.tokens <= 0) lane.tokens = lane.burst || 10
  for (;;) {
    // refill over time based on QPM
    const rate = (lane.currentQpm || lane.baseQpm || 60) / 60000
    const dt = Math.max(0, Date.now() - (lane.lastRefill || 0))
    if (!lane.lastRefill) lane.lastRefill = Date.now()
    lane.tokens = Math.min(lane.burst || 10, lane.tokens + dt * rate)
    lane.lastRefill = Date.now()

    // skip if cooling or over concurrency
    if (lane.coolingUntil && Date.now() < lane.coolingUntil) {
      await new Promise(r => setTimeout(r, 200))
      continue
    }
    if (lane.inFlight >= (lane.maxConcurrency || 2)) {
      await new Promise(r => setTimeout(r, 25))
      continue
    }
    if (lane.tokens >= 1) {
      lane.tokens -= 1
      lane.inFlight += 1
      return
    }
    await new Promise(r => setTimeout(r, 25))
  }
}


// ─────────────────────────────────────────────────────────────────────────────
// Backward-compatibility shim for legacy scripts
// (test-rateLimiter.mjs expects heliusQuotaStatus, so we export it here.)
// ─────────────────────────────────────────────────────────────────────────────

export async function withHeliusQuota(fn) {
  const lane = getLane('HELIUS')
  lane.inFlight++
  try {
    const out = await fn()
    return out
  } finally {
    lane.inFlight = Math.max(0, lane.inFlight - 1)
  }
}

export async function withDexQuota(fn) {
  const lane = getLane('DEX')
  lane.inFlight++
  try {
    const out = await fn()
    return out
  } finally {
    lane.inFlight = Math.max(0, lane.inFlight - 1)
  }
}

export async function withJitoQuota(fn) {
  const lane = getLane('JITO')
  lane.inFlight++
  try {
    const out = await fn()
    return out
  } finally {
    lane.inFlight = Math.max(0, lane.inFlight - 1)
  }
}
export function heliusQuotaStatus() {
  const lane = getLane('HELIUS')
  return {
    name: 'HELIUS',
    tokens: lane.tokens,
    burst: lane.burst,
    baseQpm: lane.baseQpm,
    currentQpm: lane.currentQpm,
    qpmFloor: lane.qpmFloor,
    inFlight: lane.inFlight,
    coolingMs: lane.coolingMs,
    strikes: lane.strikes,
  }
}

// final exports (public API)
export default {
  withJupQuota,
  withJupQuotaForMint,
  jupQuotaStatus,
  heliusQuotaStatus, // ← added for compatibility
  report429Host,
  report429,
  jup429Hook,
  reportNoRoute,
  reportNotTradable,
  reportSellRouteNotReady,
  mintSetCooldown,
  mintClearCooldown,
  mintBackoffInfo,
  isMintCooling,
  isMintQuarantined,
  mintCooldownRemainingMs,
  disabledNow,
  telemetrySnapshot,
  qpmNow,
  burstNow,
  maxConcNow,
  reportMintBackoff,
  initJupiterTier,
  jupRotateKey,
  jupCurrentApiKey,
}

