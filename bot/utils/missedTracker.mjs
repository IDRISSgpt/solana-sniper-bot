// File: bot/utils/missedTracker.mjs
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { log } from './logger.mjs';
import { normalizeMint as _normalizeMint } from '../../tools/positionsStore.mjs';
import { PublicKey } from '@solana/web3.js';

dotenv.config();

/**
 * Storage path precedence:
 *  1) MISSED_RETRY_PATH  (keeps in sync with missedRetry.mjs if you set it)
 *  2) MISSED_PATH
 *  3) ./data/missed.json
 *
 * Format is inferred by extension:
 *   - .ndjson → line-delimited JSON
 *   - otherwise → JSON array
 *
 * Env toggles / knobs (all optional):
 *   MISSED_TTL_MS           e.g. 604800000 (7 days). If unset/0 → no pruning.
 *   MISSED_CAP              e.g. 2000 (keeps at most N newest entries)
 *   MISSED_PRETTY           true|false (pretty-print JSON; NDJSON unaffected)
 *   MISSED_MAX_FILE_BYTES   soft bytes cap, e.g. 1500000
 *   MISSED_LOCK_TIMEOUT_MS  ms to wait to acquire file lock (default 1200)
 *   MISSED_LOCK_STALE_MS    stale lock age (default 30000)
 */

const PATH_ENV = (process.env.MISSED_RETRY_PATH && process.env.MISSED_RETRY_PATH.trim())
  || (process.env.MISSED_PATH && process.env.MISSED_PATH.trim())
  || './data/missed.json';

const MISSED_PATH = path.resolve(PATH_ENV);
const DATA_DIR = path.dirname(MISSED_PATH);
const EXT = path.extname(MISSED_PATH).toLowerCase();

const TTL_MS  = Number.isFinite(Number(process.env.MISSED_TTL_MS)) ? Number(process.env.MISSED_TTL_MS) : 0;
const CAP     = Number.isFinite(Number(process.env.MISSED_CAP)) ? Math.max(0, Number(process.env.MISSED_CAP)) : 0;
const PRETTY  = String(process.env.MISSED_PRETTY ?? 'false') === 'true';
const MAX_BYTES = Number.isFinite(Number(process.env.MISSED_MAX_FILE_BYTES))
  ? Number(process.env.MISSED_MAX_FILE_BYTES)
  : 1_500_000; // ~1.5MB soft guard

/* ------------------------------ file lock --------------------------------- */
const LOCK_TIMEOUT_MS = Number.isFinite(Number(process.env.MISSED_LOCK_TIMEOUT_MS))
  ? Number(process.env.MISSED_LOCK_TIMEOUT_MS)
  : 1200;

const LOCK_STALE_MS = Number.isFinite(Number(process.env.MISSED_LOCK_STALE_MS))
  ? Number(process.env.MISSED_LOCK_STALE_MS)
  : 30000;

function lockPath(file) { return `${file}.lock`; }
function ensureDir() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {} }
function tryAcquire(file) {
  const lp = lockPath(file);
  try {
    const fd = fs.openSync(lp, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    return fd;
  } catch {
    try {
      const st = fs.statSync(lp);
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        try { fs.unlinkSync(lp); } catch {}
        const fd2 = fs.openSync(lp, 'wx');
        fs.writeFileSync(fd2, JSON.stringify({ pid: process.pid, ts: Date.now(), stale: true }));
        return fd2;
      }
    } catch {}
    return null;
  }
}
function release(file, fd) {
  try { if (Number.isInteger(fd)) fs.closeSync(fd); } catch {}
  try { fs.unlinkSync(lockPath(file)); } catch {}
}
async function withFileLock(file, fn) {
  const start = Date.now();
  let fd = tryAcquire(file);
  while (!fd && Date.now() - start < LOCK_TIMEOUT_MS) {
    await new Promise(r => setTimeout(r, 30 + Math.floor(Math.random() * 30)));
    fd = tryAcquire(file);
  }
  try { return await fn(Boolean(fd)); }
  finally { if (fd) release(file, fd); }
}

/* --------------------------- Mint normalization --------------------------- */
function normalizeMintFallback(s) {
  const v = String(s || '').trim();
  if (!v) return null;
  if (v.length < 32 || v.length > 44) return null;
  try { new PublicKey(v); return v; } catch { return null; }
}
function normalizeMintStrict(input) {
  try {
    const m = _normalizeMint(input);
    return m || null;
  } catch {
    return normalizeMintFallback(input);
  }
}

/* --------------------------------- utils ---------------------------------- */
function nowIso() { return new Date().toISOString(); }
function safeParseJSON(s, fb) { try { return JSON.parse(s); } catch { return fb; } }
function fileSizeBytes(p) { try { return fs.statSync(p).size; } catch { return 0; } }

/* ------------------------------- readers ---------------------------------- */
function readJsonArray(file) {
  if (!fs.existsSync(file)) return [];
  const raw = (fs.readFileSync(file, 'utf-8') || '').trim();
  if (!raw) return [];
  const parsed = safeParseJSON(raw, []);
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') return [parsed]; // legacy single object
  return [];
}
function readNdjson(file) {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf-8') || '';
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim(); if (!s) continue;
    const obj = safeParseJSON(s, null);
    if (obj && typeof obj === 'object') out.push(obj);
  }
  return out;
}
function loadMissedRaw() {
  try { return EXT === '.ndjson' ? readNdjson(MISSED_PATH) : readJsonArray(MISSED_PATH); }
  catch (err) {
    log(`[missedTracker] ❌ Failed to read ${MISSED_PATH}: ${err?.message || err}`, 'ERROR');
    return [];
  }
}

/* -------------------------------- writers --------------------------------- */
function writeJsonArray(file, list) {
  const tmp = `${file}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(Array.isArray(list) ? list : [], null, PRETTY ? 2 : 0));
    fs.renameSync(tmp, file);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    log(`[missedTracker] ❌ Failed to save JSON: ${err?.message || err}`, 'ERROR');
  }
}
function writeNdjson(file, list) {
  const tmp = `${file}.tmp`;
  try {
    const lines = (Array.isArray(list) ? list : [])
      .map(o => { try { return JSON.stringify(o); } catch { return ''; } })
      .filter(Boolean);
    fs.writeFileSync(tmp, lines.join('\n') + (lines.length ? '\n' : ''));
    fs.renameSync(tmp, file);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    log(`[missedTracker] ❌ Failed to save NDJSON: ${err?.message || err}`, 'ERROR');
  }
}
function saveMissed(list) {
  if (EXT === '.ndjson') writeNdjson(MISSED_PATH, list);
  else writeJsonArray(MISSED_PATH, list);

  // Soft filesize guard: if too big, keep newest ~60%
  if (fileSizeBytes(MISSED_PATH) > MAX_BYTES) {
    const keep = Math.max(50, Math.floor(list.length * 0.6));
    const trimmed = list.slice(list.length - keep);
    if (EXT === '.ndjson') writeNdjson(MISSED_PATH, trimmed);
    else writeJsonArray(MISSED_PATH, trimmed);
    log(`[missedTracker] ✂️ Soft-shrunk missed file to ${keep} rows`, 'MISSED');
  }
}

/* ------------------------------ Normalizers ------------------------------- */
function coerceEntry(arg1, arg2) {
  // Shape A: recordMissed({ mint, reason, score, ...extra })
  if (arg1 && typeof arg1 === 'object' && typeof arg1.mint === 'string') {
    const normalized = normalizeMintStrict(arg1.mint);
    if (!normalized) return null;
    const { reason, score, ...rest } = arg1;
    const n = Number(score);
    return {
      mint: normalized,
      reason: reason ?? null,
      score: Number.isFinite(n) ? n : null,
      ...rest,
    };
  }
  // Shape B: recordMissed(mint, { reason|lastReason, score, ...extra })
  if (typeof arg1 === 'string') {
    const normalized = normalizeMintStrict(arg1);
    if (!normalized) return null;
    const opts = arg2 && typeof arg2 === 'object' ? arg2 : {};
    const reason = opts.reason ?? opts.lastReason ?? null;
    const n = Number(opts.score);
    const score = Number.isFinite(n) ? n : null;
    const { reason: _r, lastReason: _lr, score: _s, ...rest } = opts;
    return { mint: normalized, reason, score, ...rest };
  }
  return null;
}

/* ------------------------------ Pruning ----------------------------------- */
function pruneByTtl(list) {
  if (!TTL_MS || !Array.isArray(list) || !list.length) return list;
  const now = Date.now();
  return list.filter(e => {
    const ts = Date.parse(e?.timestamp || '') || 0;
    return ts > 0 ? (now - ts) <= TTL_MS : true; // keep if bad/missing ts
  });
}
function applyCap(list) {
  if (!CAP || !Array.isArray(list) || list.length <= CAP) return list;
  // keep newest CAP by timestamp (fallback to stable order)
  const withKey = list.map((e, i) => ({ e, i }));
  withKey.sort((a, b) => {
    const ta = Date.parse(a.e?.timestamp || '') || 0;
    const tb = Date.parse(b.e?.timestamp || '') || 0;
    if (ta !== tb) return tb - ta;
    return b.i - a.i;
  });
  return withKey.slice(0, CAP).map(x => x.e).reverse();
}

/* --------------------------------- API ------------------------------------ */
export function getMissed() {
  ensureDir();
  return withFileLock(MISSED_PATH, async () => {
    let list = loadMissedRaw();
    if (TTL_MS) {
      const pruned = pruneByTtl(list);
      if (pruned.length !== list.length) {
        list = pruned;
        saveMissed(list);
        log(`[missedTracker] 🧹 Pruned by TTL → ${list.length} entries`, 'MISSED');
      }
    }
    return list;
  });
}

/**
 * Record a missed token.
 */
export async function recordMissed(arg1, arg2) {
  // 🔒 PATCH: safe prevalidation
  const safeMint =
    typeof arg1 === 'string'
      ? normalizeMintStrict(arg1)
      : normalizeMintStrict(arg1?.mint || arg2?.mint);

  if (!safeMint) {
    log(`[missedTracker] ⚠️ Skipped recordMissed due to invalid mint: ${JSON.stringify(arg1)}`, 'WARN');
    return;
  }

  const entry0 = coerceEntry(safeMint, arg2);
  if (!entry0 || !entry0.mint) {
    log(`[missedTracker] ⚠️ Bad entry (post-coerce): ${JSON.stringify(entry0)}`, 'WARN');
    return;
  }

  const now = nowIso();
  const entry = { ...entry0, timestamp: now };

  ensureDir();
  await withFileLock(MISSED_PATH, async () => {
    let list = loadMissedRaw();
    if (TTL_MS) list = pruneByTtl(list);

    const idx = list.findIndex(e => e?.mint === entry.mint);
    if (idx >= 0) {
      const before = list[idx] || {};
      const changed =
        (entry.reason ?? null) !== (before.reason ?? null) ||
        (entry.score  ?? null) !== (before.score  ?? null) ||
        Object.keys(entry).some(k => !['mint','timestamp','reason','score'].includes(k) && entry[k] !== before[k]);

      list[idx] = { ...before, ...entry, timestamp: now };
      list = applyCap(list);
      saveMissed(list);
      if (changed) {
        log(`[missedTracker] ♻️ Updated missed token: ${entry.mint} (${entry.reason ?? 'no-reason'})`, 'MISSED');
      }
      return;
    }

    list.push(entry);
    list = applyCap(list);
    saveMissed(list);
    log(`[missedTracker] 📦 Recorded missed token: ${entry.mint} (${entry.reason ?? 'no-reason'})`, 'MISSED');
  });
}

export async function removeMissed(mint) {
  const m = normalizeMintStrict(mint);
  if (!m) return;
  ensureDir();
  await withFileLock(MISSED_PATH, async () => {
    const list = loadMissedRaw();
    const out = list.filter(e => e?.mint !== m);
    if (out.length !== list.length) {
      saveMissed(out);
      log(`[missedTracker] 🗑️ Removed ${m} from missed list`, 'MISSED');
    }
  });
}

export function setMissedReason(mint, { reason, score, ...rest } = {}) {
  return recordMissed(mint, { reason, score, ...rest });
}

export async function clearMissed() {
  ensureDir();
  await withFileLock(MISSED_PATH, async () => {
    saveMissed([]);
  });
  log('[missedTracker] 🧹 Cleared missed list', 'MISSED');
}

export async function getMissedByMint(mint) {
  const m = normalizeMintStrict(mint);
  if (!m) return null;
  const list = await getMissed();
  return list.find(e => e?.mint === m) || null;
}

export async function pruneOldMissed({ maxAgeMs } = {}) {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return 0;
  ensureDir();
  return withFileLock(MISSED_PATH, async () => {
    let list = loadMissedRaw();
    const before = list.length;
    const now = Date.now();
    list = list.filter(e => {
      const ts = Date.parse(e?.timestamp || '') || 0;
      return ts > 0 ? (now - ts) <= maxAgeMs : true;
    });
    if (list.length !== before) saveMissed(list);
    return Math.max(0, before - list.length);
  });
}

export default {
  getMissed,
  recordMissed,
  removeMissed,
  setMissedReason,
  clearMissed,
  getMissedByMint,
  pruneOldMissed,
};
