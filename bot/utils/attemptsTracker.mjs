// File: bot/utils/attemptsTracker.mjs
// PATCH ADDITIONS:
// - import { EventEmitter } from 'events'
// - export const emitter = new EventEmitter()
// - ATTEMPTS_LOG_PATH + appendLine()
// - addAttempt(event, mint, meta), emit(event, mint, meta)
// - recordAttempt(): emit events + append NDJSON line to attempts.log
// - default export now includes { emitter, addAttempt, emit }

import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events'; // ← ADDED

/**
 * Attempts + Missed tracker with:
 *  • Atomic writes (tmp + rename) + tmp cleanup
 *  • Optional per-file lock (multi-process safe with stale lock cleanup)
 *  • JSON and NDJSON support for "missed" (backward compatible)
 *  • De-dupe bursty attempts
 *  • TTL pruning + lightweight stats
 *  • Field-size clamps + safe "extra" shrinking
 *  • Optional pretty/minified JSON
 *  • Soft file-size guards to avoid runaway growth
 *  • NEW: ATTEMPTS_ENABLED toggle + ATTEMPTS_SOURCE_DEFAULT
 *  • NEW: getRecentByMint(mint, n) + purgeAll()
 *
 * Patch (2025-09):
 *  • Hardened atomic writers: fsync tmp + best-effort .bak of previous file; Windows-safe rename.
 *  • Safer tmp filenames (pid + timestamp) to avoid cross-process collisions.
 *  • Minor resilience polish in JSON/NDJSON readers.
 */

/* ------------------------------ config/env -------------------------------- */
const DATA_DIR = process.env.DATA_DIR || './data';
const ATTEMPTS_PATH = path.join(DATA_DIR, 'attempts.json');
// Use env (matches webhook default of ./data/missed.ndjson)
const MISSED_PATH = process.env.MISSED_PATH || path.join(DATA_DIR, 'missed.ndjson');

// ← ADDED: lightweight NDJSON stream for doctor telemetry tailing
const ATTEMPTS_LOG_PATH = path.join(DATA_DIR, 'attempts.log'); // ← ADDED

// global on/off (default on)
const ATTEMPTS_ENABLED = String(process.env.ATTEMPTS_ENABLED ?? 'true') === 'true';

// default source tag if caller omits it
const ATTEMPTS_SOURCE_DEFAULT = String(process.env.ATTEMPTS_SOURCE_DEFAULT || 'pipeline');

/* keep attempts file lean but useful */
const MAX_ATTEMPTS = Number.isFinite(Number(process.env.ATTEMPTS_MAX_ROWS))
  ? Number(process.env.ATTEMPTS_MAX_ROWS)
  : 2000;

/* de-dupe identical, rapid-fire entries (same mint+status+reason+amm+symbol+source) */
const ATTEMPTS_DEDUPE_MS = Number.isFinite(Number(process.env.ATTEMPTS_DEDUPE_MS))
  ? Number(process.env.ATTEMPTS_DEDUPE_MS)
  : 2000;

/* missed tokens TTL (for background re-tries); default ~3 days */
const MISSED_TTL_MS = Number.isFinite(Number(process.env.MISSED_TTL_MS))
  ? Number(process.env.MISSED_TTL_MS)
  : 3 * 24 * 60 * 60 * 1000;

/* hard cap missed list length */
const MAX_MISSED_ROWS = Number.isFinite(Number(process.env.MISSED_MAX_ROWS))
  ? Number(process.env.MISSED_MAX_ROWS)
  : 500;

/* optional pretty printing (defaults to compact to save bytes) */
const ATTEMPTS_PRETTY = String(process.env.ATTEMPTS_PRETTY ?? 'false') === 'true';
const MISSED_PRETTY   = String(process.env.MISSED_PRETTY   ?? 'false') === 'true';

/* soft byte caps (extra guard in addition to MAX_* rows) */
const ATTEMPTS_MAX_FILE_BYTES = Number.isFinite(Number(process.env.ATTEMPTS_MAX_FILE_BYTES))
  ? Number(process.env.ATTEMPTS_MAX_FILE_BYTES)
  : 1_500_000; // ~1.5 MB

const MISSED_MAX_FILE_BYTES = Number.isFinite(Number(process.env.MISSED_MAX_FILE_BYTES))
  ? Number(process.env.MISSED_MAX_FILE_BYTES)
  : 1_500_000;

/* field length clamps (avoid giant strings) */
const REASON_MAX_LEN  = Number(process.env.ATTEMPTS_REASON_MAX_LEN  ?? 120);
const SYMBOL_MAX_LEN  = Number(process.env.ATTEMPTS_SYMBOL_MAX_LEN  ?? 40);
const SOURCE_MAX_LEN  = Number(process.env.ATTEMPTS_SOURCE_MAX_LEN  ?? 40);
const AMM_MAX_LEN     = Number(process.env.ATTEMPTS_AMM_MAX_LEN     ?? 40);
const TXID_MAX_LEN    = Number(process.env.ATTEMPTS_TXID_MAX_LEN    ?? 200);
const MINT_MAX_LEN    = Number(process.env.ATTEMPTS_MINT_MAX_LEN    ?? 64);
const NOTES_MAX_LEN   = Number(process.env.MISSED_NOTES_MAX_LEN     ?? 240);

/* "extra" payload guard */
const EXTRA_MAX_BYTES = Number.isFinite(Number(process.env.ATTEMPTS_EXTRA_MAX_BYTES))
  ? Number(process.env.ATTEMPTS_EXTRA_MAX_BYTES)
  : 2048;

/* --------------------------- file-lock settings --------------------------- */
const LOCK_TIMEOUT_MS = Number.isFinite(Number(process.env.ATTEMPTS_LOCK_TIMEOUT_MS))
  ? Number(process.env.ATTEMPTS_LOCK_TIMEOUT_MS)
  : 1200; // ~1.2s

const LOCK_STALE_MS = Number.isFinite(Number(process.env.ATTEMPTS_LOCK_STALE_MS))
  ? Number(process.env.ATTEMPTS_LOCK_STALE_MS)
  : 30_000; // 30s

function lockPath(file) { return `${file}.lock`; }
function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function tryAcquire(file) {
  const lp = lockPath(file);
  try {
    const fd = fs.openSync(lp, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    return fd;
  } catch (e) {
    // Maybe stale?
    try {
      const st = fs.statSync(lp);
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        try { fs.unlinkSync(lp); } catch {}
        const fd2 = fs.openSync(lp, 'wx');
        fs.writeFileSync(fd2, JSON.stringify({ pid: process.pid, ts: Date.now(), stale: true }));
        return fd2;
      }
    } catch { /* ignore */ }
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
  // If we couldn't acquire, proceed without a lock to avoid blocking bot logic.
  // We still do atomic write via tmp+rename; worst-case: last-writer-wins.
  try {
    return await fn(Boolean(fd));
  } finally {
    if (fd) release(file, fd);
  }
}

/* ------------------------------- JSON utils ------------------------------ */
function readJsonRaw(file) {
  if (!fs.existsSync(file)) return undefined;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    // ⬇️ try to recover using a backup if present
    try {
      const bak = `${file}.bak`;
      if (fs.existsSync(bak)) {
        const rawBak = fs.readFileSync(bak, 'utf8');
        return rawBak ? JSON.parse(rawBak) : undefined;
      }
    } catch { /* ignore */ }
    return undefined;
  }
}

// Windows/POSIX-safe atomic write with fsync + .bak fallback
function atomicWriteString(file, body) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, body, 'utf8');
    try { fs.fsyncSync(fd); } catch { /* best effort */ }
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
  try {
    // best-effort backup of previous file
    if (fs.existsSync(file)) {
      try { fs.copyFileSync(file, `${file}.bak`); } catch { /* ignore backup errors */ }
    }
    // rename over (Windows-safe double attempt)
    try { fs.renameSync(tmp, file); }
    catch {
      try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch {}
      fs.renameSync(tmp, file);
    }
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

// robust tmp+rename with fsync + .bak
function writeJsonSafe(file, obj, { pretty = false } = {}) {
  const spaces = pretty ? 2 : 0;
  const body = JSON.stringify(obj, null, spaces);
  atomicWriteString(file, body);
}

function isNdjsonPath(p) { return String(p || '').toLowerCase().endsWith('.ndjson'); }
function readNdjsonRaw(file) {
  if (!fs.existsSync(file)) return [];
  try {
    const raw = fs.readFileSync(file, 'utf8') || '';
    return raw
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    try { fs.copyFileSync(file, `${file}.bak`); } catch {}
    return [];
  }
}
function writeNdjsonSafe(file, arr, { pretty = false } = {}) {
  // NDJSON is line-delimited; pretty flag is ignored intentionally
  const body = (Array.isArray(arr) ? arr : []).map(o => JSON.stringify(o)).join('\n') + '\n';
  atomicWriteString(file, body);
}

/* ------------------------------- normalizers ----------------------------- */
function normalizeAttempts(raw) {
  if (raw === undefined) return { attempts: [] };
  if (Array.isArray(raw)) return { attempts: raw.filter(Boolean) };
  if (typeof raw === 'object' && raw !== null) {
    const arr = Array.isArray(raw.attempts) ? raw.attempts : [];
    return { attempts: arr.filter(Boolean) };
  }
  return { attempts: [] };
}
function normalizeMissedArray(raw) {
  // Return a plain array of items: { mint, symbol?, firstSeenTs, lastSeenTs, lastReason?, notes? }
  if (raw === undefined) return [];
  if (Array.isArray(raw)) return raw.filter(Boolean);
  if (typeof raw === 'object' && raw !== null) {
    const arr = Array.isArray(raw.tokens) ? raw.tokens : [];
    return arr.filter(Boolean);
  }
  return [];
}

/* --------------------------------- helpers ------------------------------- */
function nowTs() { return new Date().toISOString(); }
function parseTs(ts) { const t = Date.parse(ts); return Number.isFinite(t) ? t : 0; }
function isFiniteNum(n) { return typeof n === 'number' && Number.isFinite(n); }
function clampStr(v, max) {
  if (v == null) return v;
  const s = String(v);
  return s.length > max ? s.slice(0, Math.max(0, max - 1)) + '…' : s;
}
function sameKey(a, b) {
  return a.mint === b.mint
    && a.status === b.status
    && a.reason === b.reason
    && (a.amm ?? null) === (b.amm ?? null)
    && (a.symbol ?? null) === (b.symbol ?? null)
    && (a.source ?? null) === (b.source ?? null);
}
function pruneArrayByAge(arr, tsKey, maxAgeMs) {
  if (!Array.isArray(arr) || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return;
  const cutoff = Date.now() - maxAgeMs;
  for (let i = arr.length - 1; i >= 0; i--) {
    const t = parseTs(arr[i]?.[tsKey]);
    if (t && t < cutoff) arr.splice(i, 1);
  }
}

function fileSizeBytes(p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}

function shrinkExtra(extra) {
  try {
    // remove known heavy keys
    if (extra && typeof extra === 'object') {
      const e2 = { ...extra };
      for (const k of ['swapTransaction', 'routePlan', 'marketInfos', 'accounts', 'instruction', 'logs', 'pairs']) {
        if (k in e2) delete e2[k];
      }
      const raw = JSON.stringify(e2);
      if (raw.length <= EXTRA_MAX_BYTES) return e2;
      // fallback: very small preview
      return { note: 'extra_truncated', preview: raw.slice(0, Math.max(200, Math.floor(EXTRA_MAX_BYTES / 4))) + '…' };
    }
    const s = String(extra ?? '');
    if (s.length <= EXTRA_MAX_BYTES) return s;
    return s.slice(0, EXTRA_MAX_BYTES - 1) + '…';
  } catch {
    return undefined;
  }
}

/* -------------------------- ADDED: emitter & helpers ---------------------- */
export const emitter = new EventEmitter(); // ← ADDED

function appendLine(obj) { // ← ADDED
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFile(ATTEMPTS_LOG_PATH, JSON.stringify(obj) + '\n', () => {});
  } catch { /* ignore */ }
}

// Public additive hook: emit a structured attempt event (no I/O guarantees)  ← ADDED
export function addAttempt(event, mint, meta = {}) {
  try {
    const ev = String(event || '').toUpperCase();
    const row = {
      t: Date.now(),
      event: ev,
      mint: clampStr(mint || 'unknown', MINT_MAX_LEN),
      meta: meta && typeof meta === 'object' ? meta : {},
    };
    appendLine(row);
    try { emitter.emit('attempt', ev, row.mint, row.meta); } catch {}
    try { emitter.emit(ev, row.mint, row.meta); } catch {}
  } catch { /* noop */ }
}
// alias kept for compatibility with doctor fallback spec                  ← ADDED
export const emit = addAttempt; // ← ADDED

/* -------------------------------- Attempts ------------------------------- */

export async function recordAttempt(entry = {}) {
  try {
    if (!ATTEMPTS_ENABLED) return null; // early out if disabled
    ensureDir();

    // sanitize + clamp
    const clean = {
      ts: nowTs(),
      lastTs: null,
      mint: clampStr(entry.mint || 'unknown', MINT_MAX_LEN),
      symbol: clampStr(entry.symbol ?? null, SYMBOL_MAX_LEN),
      source: clampStr(entry.source ?? ATTEMPTS_SOURCE_DEFAULT, SOURCE_MAX_LEN),
      reason: clampStr(entry.reason ?? null, REASON_MAX_LEN),
      status: clampStr(entry.status || 'skipped', 24),
      lp: isFiniteNum(entry.lp) ? Number(entry.lp) : null,
      slippage: isFiniteNum(entry.slippage) ? Number(entry.slippage) : null,
      amm: clampStr(entry.amm ?? null, AMM_MAX_LEN),
      txid: clampStr(entry.txid ?? null, TXID_MAX_LEN),
      retries: isFiniteNum(entry.retries) ? entry.retries : null,
      extra: shrinkExtra(entry.extra),
      count: 1,
    };

    return await withFileLock(ATTEMPTS_PATH, async () => {
      const raw = readJsonRaw(ATTEMPTS_PATH);
      const db = normalizeAttempts(raw);

      // De-dupe merge on tail (most recent)
      const last = db.attempts[db.attempts.length - 1];
      if (last && sameKey(last, clean)) {
        const lastTime = parseTs(last.lastTs || last.ts);
        const now = Date.now();
        if (now - lastTime <= ATTEMPTS_DEDUPE_MS) {
          last.count = isFiniteNum(last.count) ? (last.count + 1) : 2;
          last.lastTs = clean.ts;
          if (clean.txid && notEmpty(last.txid)) last.txid = last.txid; // keep existing if present
          else if (clean.txid) last.txid = clean.txid;
          if (isFiniteNum(clean.lp)) last.lp = clean.lp;
          if (isFiniteNum(clean.slippage)) last.slippage = clean.slippage;
          if (clean.extra) last.extra = shrinkExtra({ ...(last.extra || {}), ...(clean.extra || {}) });
          writeJsonSafe(ATTEMPTS_PATH, db, { pretty: ATTEMPTS_PRETTY });

          // ← ADDED: emit + NDJSON append (de-dupe path)
          try {
            const ev = String(last.status || '').toUpperCase();
            const meta = {
              reason: last.reason ?? null,
              amm: last.amm ?? null,
              symbol: last.symbol ?? null,
              txid: last.txid ?? null,
              retries: last.retries ?? null,
              lp: last.lp ?? null,
              slippage: last.slippage ?? null,
              extra: last.extra ?? undefined,
            };
            appendLine({ t: Date.now(), event: ev, mint: last.mint, meta });
            try { emitter.emit('attempt', ev, last.mint, meta); } catch {}
            try { emitter.emit(ev, last.mint, meta); } catch {}
          } catch { /* ignore */ }

          // soft filesize guard (post-write) — drop oldest 25%, keep newest 75%
          if (fileSizeBytes(ATTEMPTS_PATH) > ATTEMPTS_MAX_FILE_BYTES) {
            const start = Math.max(0, Math.floor(db.attempts.length * 0.25));
            db.attempts = db.attempts.slice(start); // keep 75%
            writeJsonSafe(ATTEMPTS_PATH, db, { pretty: ATTEMPTS_PRETTY });
          }
          return last;
        }
      }

      db.attempts.push(clean);
      if (db.attempts.length > MAX_ATTEMPTS) {
        db.attempts = db.attempts.slice(db.attempts.length - MAX_ATTEMPTS);
      }

      writeJsonSafe(ATTEMPTS_PATH, db, { pretty: ATTEMPTS_PRETTY });

      // ← ADDED: emit + NDJSON append (new row path)
      try {
        const ev = String(clean.status || '').toUpperCase();
        const meta = {
          reason: clean.reason ?? null,
          amm: clean.amm ?? null,
          symbol: clean.symbol ?? null,
          txid: clean.txid ?? null,
          retries: clean.retries ?? null,
          lp: clean.lp ?? null,
          slippage: clean.slippage ?? null,
          extra: clean.extra ?? undefined,
        };
        appendLine({ t: Date.now(), event: ev, mint: clean.mint, meta });
        try { emitter.emit('attempt', ev, clean.mint, meta); } catch {}
        try { emitter.emit(ev, clean.mint, meta); } catch {}
      } catch { /* ignore */ }

      // soft filesize guard (post-write)
      if (fileSizeBytes(ATTEMPTS_PATH) > ATTEMPTS_MAX_FILE_BYTES) {
        const target = Math.max(100, Math.floor(db.attempts.length * 0.6));
        db.attempts = db.attempts.slice(db.attempts.length - target);
        writeJsonSafe(ATTEMPTS_PATH, db, { pretty: ATTEMPTS_PRETTY });
      }

      return clean;
    });
  } catch {
    return null;
  }
}

function notEmpty(v){ return v != null && v !== ''; }

export async function getAttempts(opts = {}) {
  try {
    ensureDir();
    const raw = readJsonRaw(ATTEMPTS_PATH);
    const db = normalizeAttempts(raw);
    let rows = db.attempts;

    if (opts.status) rows = rows.filter(a => a.status === opts.status);
    if (opts.mint) rows = rows.filter(a => a.mint === opts.mint);
    if (opts.source) rows = rows.filter(a => a.source === opts.source);

    if (typeof opts.sinceMs === 'number' && opts.sinceMs > 0) {
      const cutoff = Date.now() - opts.sinceMs;
      rows = rows.filter(a => parseTs(a.ts) >= cutoff || parseTs(a.lastTs) >= cutoff);
    }

    if (opts.search && typeof opts.search === 'string' && opts.search.trim()) {
      const q = opts.search.trim().toLowerCase();
      rows = rows.filter(a =>
        (a.reason || '').toLowerCase().includes(q) ||
        (a.amm || '').toLowerCase().includes(q) ||
        (a.symbol || '').toLowerCase().includes(q) ||
        (a.source || '').toLowerCase().includes(q) ||
        (a.mint || '').toLowerCase().includes(q)
      );
    }

    rows = rows.sort((a, b) => (parseTs(b.lastTs || b.ts) - parseTs(a.lastTs || a.ts)));
    const limit = typeof opts.limit === 'number' ? opts.limit : 200;
    return rows.slice(0, Math.max(0, limit)); // allow 0
  } catch {
    return [];
  }
}

export async function getRecentByMint(mint, n = 20) {
  try {
    const rows = await getAttempts({ mint, limit: MAX_ATTEMPTS });
    return rows.slice(0, Math.max(1, n));
  } catch {
    return [];
  }
}

export async function clearAttempts() {
  try {
    ensureDir();
    await withFileLock(ATTEMPTS_PATH, async () => {
      writeJsonSafe(ATTEMPTS_PATH, { attempts: [] }, { pretty: ATTEMPTS_PRETTY });
    });
    return true;
  } catch {
    return false;
  }
}

export async function pruneOldAttempts({ maxAgeMs } = {}) {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return 0;
  try {
    ensureDir();
    return await withFileLock(ATTEMPTS_PATH, async () => {
      const raw = readJsonRaw(ATTEMPTS_PATH);
      const db = normalizeAttempts(raw);
      const cutoff = Date.now() - maxAgeMs;
      const before = db.attempts.length;
      db.attempts = db.attempts.filter(a =>
        parseTs(a.ts) >= cutoff || parseTs(a.lastTs) >= cutoff
      );
      writeJsonSafe(ATTEMPTS_PATH, db, { pretty: ATTEMPTS_PRETTY });
      return Math.max(0, before - db.attempts.length);
    });
  } catch {
    return 0;
  }
}

export async function getAttemptStats({ sinceMs } = {}) {
  const rows = await getAttempts({ sinceMs, limit: MAX_ATTEMPTS });
  const by = (key) =>
    rows.reduce((m, r) => {
      const k = r[key] ?? 'null';
      m[k] = (m[k] || 0) + (isFiniteNum(r.count) ? r.count : 1);
      return m;
    }, {});
  return {
    total: rows.reduce((n, r) => n + (isFiniteNum(r.count) ? r.count : 1), 0),
    byStatus: by('status'),
    byReason: by('reason'),
    bySource: by('source'),
  };
}

/* -------------------------------- Missed --------------------------------- */

// Backward-compatible: supports recordMissed(mint, {…}) AND recordMissed({ mint, … })
export async function recordMissed(arg1, arg2 = {}) {
  try {
    ensureDir();

    let mint, symbol = null, lastReason = null, notes = null;
    if (typeof arg1 === 'string') {
      mint = arg1;
      symbol = arg2.symbol ?? null;
      lastReason = arg2.lastReason ?? null;
      notes = arg2.notes ?? null;
    } else if (arg1 && typeof arg1 === 'object') {
      mint = arg1.mint;
      symbol = arg1.symbol ?? null;
      lastReason = arg1.lastReason ?? null;
      notes = arg1.notes ?? null;
    }
    if (!mint) return false;

    // clamp text-y fields
    mint = clampStr(mint, MINT_MAX_LEN);
    symbol = clampStr(symbol, SYMBOL_MAX_LEN);
    lastReason = clampStr(lastReason, REASON_MAX_LEN);
    notes = clampStr(notes, NOTES_MAX_LEN);

    return await withFileLock(MISSED_PATH, async () => {
      // Load current set (JSON or NDJSON)
      let list = isNdjsonPath(MISSED_PATH)
        ? readNdjsonRaw(MISSED_PATH)
        : normalizeMissedArray(readJsonRaw(MISSED_PATH));

      // TTL prune
      pruneArrayByAge(list, 'lastSeenTs', MISSED_TTL_MS);

      const now = nowTs();
      const idx = list.findIndex(t => t.mint === mint);
      if (idx === -1) {
        list.push({ mint, symbol, firstSeenTs: now, lastSeenTs: now, lastReason, notes });
      } else {
        const row = list[idx];
        row.symbol = symbol ?? row.symbol ?? null;
        row.lastSeenTs = now;
        row.lastReason = lastReason ?? row.lastReason ?? null;
        if (notes) row.notes = notes;
      }

      // keep modest
      if (list.length > MAX_MISSED_ROWS) list = list.slice(list.length - MAX_MISSED_ROWS);

      if (isNdjsonPath(MISSED_PATH)) writeNdjsonSafe(MISSED_PATH, list);
      else writeJsonSafe(MISSED_PATH, { tokens: list }, { pretty: MISSED_PRETTY });

      // soft filesize guard
      if (fileSizeBytes(MISSED_PATH) > MISSED_MAX_FILE_BYTES) {
        const target = Math.max(50, Math.floor(list.length * 0.6));
        list = list.slice(list.length - target);
        if (isNdjsonPath(MISSED_PATH)) writeNdjsonSafe(MISSED_PATH, list);
        else writeJsonSafe(MISSED_PATH, { tokens: list }, { pretty: MISSED_PRETTY });
      }

      return true;
    });
  } catch {
    return false;
  }
}

export async function getMissed() {
  try {
    ensureDir();
    let list = isNdjsonPath(MISSED_PATH)
      ? readNdjsonRaw(MISSED_PATH)
      : normalizeMissedArray(readJsonRaw(MISSED_PATH));

    const before = list.length;
    pruneArrayByAge(list, 'lastSeenTs', MISSED_TTL_MS);

    if (list.length !== before) {
      await withFileLock(MISSED_PATH, async () => {
        if (isNdjsonPath(MISSED_PATH)) writeNdjsonSafe(MISSED_PATH, list);
        else writeJsonSafe(MISSED_PATH, { tokens: list }, { pretty: MISSED_PRETTY });
      });
    }

    return list.sort((a, b) => parseTs(b.lastSeenTs) - parseTs(a.lastSeenTs));
  } catch {
    return [];
  }
}

export async function clearMissed() {
  try {
    ensureDir();
    await withFileLock(MISSED_PATH, async () => {
      if (isNdjsonPath(MISSED_PATH)) writeNdjsonSafe(MISSED_PATH, []);
      else writeJsonSafe(MISSED_PATH, { tokens: [] }, { pretty: MISSED_PRETTY });
    });
  } catch {
    return false;
  }
  return true;
}

export async function removeMissed(mint) {
  try {
    ensureDir();
    mint = clampStr(mint, MINT_MAX_LEN);
    return await withFileLock(MISSED_PATH, async () => {
      let list = isNdjsonPath(MISSED_PATH)
        ? readNdjsonRaw(MISSED_PATH)
        : normalizeMissedArray(readJsonRaw(MISSED_PATH));

      const before = list.length;
      list = list.filter(t => t.mint !== mint);

      if (isNdjsonPath(MISSED_PATH)) writeNdjsonSafe(MISSED_PATH, list);
      else writeJsonSafe(MISSED_PATH, { tokens: list }, { pretty: MISSED_PRETTY });

      return Math.max(0, before - list.length);
    });
  } catch {
    return 0;
  }
}

export async function pruneOldMissed({ maxAgeMs } = {}) {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return 0;
  try {
    ensureDir();
    return await withFileLock(MISSED_PATH, async () => {
      let list = isNdjsonPath(MISSED_PATH)
        ? readNdjsonRaw(MISSED_PATH)
        : normalizeMissedArray(readJsonRaw(MISSED_PATH));

      const before = list.length;
      pruneArrayByAge(list, 'lastSeenTs', maxAgeMs);

      if (isNdjsonPath(MISSED_PATH)) writeNdjsonSafe(MISSED_PATH, list);
      else writeJsonSafe(MISSED_PATH, { tokens: list }, { pretty: MISSED_PRETTY });

      return Math.max(0, before - list.length);
    });
  } catch {
    return 0;
  }
}

/* ------------------------------- convenience ----------------------------- */
export async function purgeAll() {
  // Clear attempts + missed in one call
  const ok1 = await clearAttempts();
  const ok2 = await clearMissed();
  return ok1 && ok2;
}
export default {
  recordAttempt,
  getAttempts,
  getRecentByMint,
  clearAttempts,
  pruneOldAttempts,
  getAttemptStats,
  recordMissed,
  getMissed,
  clearMissed,
  removeMissed,
  pruneOldMissed,
  purgeAll,
  // ← ADDED exports in default for consumers expecting a single object
  emitter,
  addAttempt,
  emit,
};
