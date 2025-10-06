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
 * Optional prune:
 *   MISSED_TTL_MS = e.g. 604800000 (7 days). If unset/0 → no pruning.
 * Optional cap:
 *   MISSED_CAP = e.g. 2000 (keeps at most N newest entries)
 */
const PATH_ENV = (process.env.MISSED_RETRY_PATH && process.env.MISSED_RETRY_PATH.trim())
  || (process.env.MISSED_PATH && process.env.MISSED_PATH.trim())
  || './data/missed.json';

const MISSED_PATH = path.resolve(PATH_ENV);
const DATA_DIR = path.dirname(MISSED_PATH);
const EXT = path.extname(MISSED_PATH).toLowerCase();

const TTL_MS = Number.isFinite(Number(process.env.MISSED_TTL_MS)) ? Number(process.env.MISSED_TTL_MS) : 0;
const CAP    = Number.isFinite(Number(process.env.MISSED_CAP))    ? Math.max(0, Number(process.env.MISSED_CAP)) : 0;

function nowIso() { return new Date().toISOString(); }

if (!fs.existsSync(DATA_DIR)) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}
}

/* --------------------------- Mint normalization --------------------------- */

function normalizeMintFallback(s) {
  const v = String(s || '').trim();
  if (!v) return null;
  if (v.length < 32 || v.length > 44) return null;
  try {
    // Validate base58 & curve by constructing PublicKey
    new PublicKey(v);
    return v;
  } catch { return null; }
}
function normalizeMintStrict(input) {
  try {
    const m = _normalizeMint(input);
    return m || null;
  } catch {
    return normalizeMintFallback(input);
  }
}

/* ------------------------------- IO helpers ------------------------------- */

function _safeJsonParse(s, fallback) {
  try { return JSON.parse(s); } catch { return fallback; }
}

function _readJsonArray(file) {
  if (!fs.existsSync(file)) return [];
  const raw = (fs.readFileSync(file, 'utf-8') || '').trim();
  if (!raw) return [];
  const parsed = _safeJsonParse(raw, []);
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') return [parsed]; // legacy single object
  return [];
}

function _readNdjson(file) {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf-8') || '';
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    const obj = _safeJsonParse(s, null);
    if (obj && typeof obj === 'object') out.push(obj);
  }
  return out;
}

function _writeJsonArray(file, list) {
  try {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Array.isArray(list) ? list : [], null, 2));
    fs.renameSync(tmp, file);
  } catch (err) {
    log(`[missedTracker] ❌ Failed to save JSON: ${err?.message || err}`, 'ERROR');
  }
}

function _writeNdjson(file, list) {
  try {
    const tmp = `${file}.tmp`;
    const lines = (Array.isArray(list) ? list : [])
      .map(o => { try { return JSON.stringify(o); } catch { return ''; } })
      .filter(Boolean);
    fs.writeFileSync(tmp, lines.join('\n') + (lines.length ? '\n' : ''));
    fs.renameSync(tmp, file);
  } catch (err) {
    log(`[missedTracker] ❌ Failed to save NDJSON: ${err?.message || err}`, 'ERROR');
  }
}

function loadMissedRaw() {
  try {
    return EXT === '.ndjson' ? _readNdjson(MISSED_PATH) : _readJsonArray(MISSED_PATH);
  } catch (err) {
    log(`[missedTracker] ❌ Failed to read ${MISSED_PATH}: ${err?.message || err}`, 'ERROR');
    return [];
  }
}

function saveMissed(list) {
  if (EXT === '.ndjson') _writeNdjson(MISSED_PATH, list);
  else _writeJsonArray(MISSED_PATH, list);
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
    return b.i - a.i; // newer index last → keep later ones
  });
  return withKey.slice(0, CAP).map(x => x.e).reverse();
}

/* --------------------------------- API ------------------------------------ */

/** Return the current missed list (array of entries), after TTL pruning (and persisted if pruned). */
export function getMissed() {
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
}

/**
 * Record a missed token.
 * Accepts:
 *   - recordMissed({ mint, reason, score, ...extra })
 *   - recordMissed(mint, { reason|lastReason, score, ...extra })
 *
 * Behavior:
 *   - strict mint normalization (shared logic with positionsStore)
 *   - de-dupes by mint
 *   - updates timestamp & changed fields on reinsert
 *   - applies TTL pruning and optional CAP
 */
export function recordMissed(arg1, arg2) {
  try {
    const entry0 = coerceEntry(arg1, arg2);
    if (!entry0 || !entry0.mint) {
      log(`[missedTracker] ⚠️ Bad entry: ${JSON.stringify(entry0)}`, 'ERROR');
      return;
    }

    const now = nowIso();
    const entry = { ...entry0, timestamp: now };

    // Load and prune first
    let list = getMissed(); // already TTL-prunes & persists if needed

    // Upsert by mint
    const idx = list.findIndex(e => e?.mint === entry.mint);
    if (idx >= 0) {
      const before = list[idx] || {};
      const changed =
        (entry.reason ?? null) !== (before.reason ?? null) ||
        (entry.score  ?? null) !== (before.score  ?? null) ||
        Object.keys(entry).some(k => !['mint','timestamp','reason','score'].includes(k) && entry[k] !== before[k]);

      if (changed) {
        list[idx] = { ...before, ...entry, timestamp: now };
        // Apply CAP after update
        list = applyCap(list);
        saveMissed(list);
        log(`[missedTracker] ♻️ Updated missed token: ${entry.mint} (${entry.reason ?? 'no-reason'})`, 'MISSED');
      }
      return;
    }

    list.push(entry);
    list = applyCap(list);
    saveMissed(list);
    log(`[missedTracker] 📦 Recorded missed token: ${entry.mint} (${entry.reason ?? 'no-reason'})`, 'MISSED');
  } catch (err) {
    log(`[missedTracker] ❌ Error recording missed token: ${err?.message || err}`, 'ERROR');
  }
}

/** Remove a mint from the missed list. */
export function removeMissed(mint) {
  try {
    const m = normalizeMintStrict(mint);
    if (!m) return;
    const list = getMissed();
    const out = list.filter(e => e?.mint !== m);
    if (out.length !== list.length) {
      saveMissed(out);
      log(`[missedTracker] 🗑️ Removed ${m} from missed list`, 'MISSED');
    }
  } catch (err) {
    log(`[missedTracker] ❌ removeMissed error: ${err?.message || err}`, 'ERROR');
  }
}

/** Update reason/score for an existing mint (creates if absent). */
export function setMissedReason(mint, { reason, score, ...rest } = {}) {
  recordMissed(mint, { reason, score, ...rest });
}

/** Clear the missed list entirely. */
export function clearMissed() {
  try {
    saveMissed([]);
    log('[missedTracker] 🧹 Cleared missed list', 'MISSED');
  } catch (err) {
    log(`[missedTracker] ❌ clearMissed error: ${err?.message || err}`, 'ERROR');
  }
}
