// ──────────────────────────────────────────────────────────────────────────────
// File: bot/utils/watchdog.mjs
// Purpose: Unified heartbeat + watchdog for all daemons (sniper, autosell, doctor)
// ------------------------------------------------------------------------------
// • Atomic writes (fsync + rename) to prevent partial heartbeats
// • JSON + legacy numeric mode
// • Jittered unref() timers to avoid synchronized spikes
// • Telegram alert support with “notify once” guard
// • Doctor telemetry emission for health dashboard
// • Backward-compatible with legacy heartbeat.mjs
// • CLI support: `node bot/utils/watchdog.mjs [check]`
// ------------------------------------------------------------------------------
// ENV (optional):
//   HEARTBEAT_FILE=./data/heartbeat.txt
//   WATCHDOG_THRESHOLD_MS=120000
//   WATCHDOG_JSON=true|false
//   WATCHDOG_JITTER_PCT=0.15
//   WATCHDOG_LOG_EVERY=5
//   WATCHDOG_LABEL=sniper
//   WATCHDOG_ALERT_TG=true|false
//   WATCHDOG_NOTIFY_ONCE=true|false
// ------------------------------------------------------------------------------

import './env.mjs';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { log } from './logger.mjs';

const TAG = 'WATCHDOG';

// ------------------------------------------------------------------------------
// Configuration
// ------------------------------------------------------------------------------

const HEARTBEAT_FILE = path.resolve(
  (process.env.HEARTBEAT_FILE && process.env.HEARTBEAT_FILE.trim()) ||
    './data/heartbeat.txt'
);

const DEFAULT_THRESHOLD_MS = Math.max(
  5000,
  Number(process.env.WATCHDOG_THRESHOLD_MS ?? 2 * 60 * 1000)
);

const JSON_MODE =
  String(process.env.WATCHDOG_JSON ?? 'false').toLowerCase() === 'true';
const JITTER_PCT = Math.min(
  0.95,
  Math.max(0, Number(process.env.WATCHDOG_JITTER_PCT ?? 0.15))
);
const LOG_EVERY = Math.max(1, Number(process.env.WATCHDOG_LOG_EVERY ?? 1));
const DEFAULT_LABEL = (process.env.WATCHDOG_LABEL || '').trim() || undefined;
const ALERT_TG =
  String(process.env.WATCHDOG_ALERT_TG ?? 'true').toLowerCase() === 'true';
const NOTIFY_ONCE =
  String(process.env.WATCHDOG_NOTIFY_ONCE ?? 'true').toLowerCase() === 'true';

// ------------------------------------------------------------------------------
// Internals
// ------------------------------------------------------------------------------

function ensureDirFor(filePath) {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    log(`[Watchdog] ⚠️ Failed to ensure directory for ${filePath}: ${e.message}`, TAG);
  }
}

function atomicWrite(filePath, contents) {
  const dir = path.dirname(filePath);
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${Math.random()
      .toString(36)
      .slice(2)}`
  );
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    if (typeof contents === 'string' || contents instanceof Buffer) {
      fs.writeFileSync(fd, contents);
    } else {
      fs.writeFileSync(fd, JSON.stringify(contents));
    }
    try {
      fs.fsyncSync(fd);
    } catch {
      /* some FS may not fsync tmp; best-effort */
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {}
    try {
      fs.renameSync(tmp, filePath);
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }
}

function parseJsonTs(j) {
  if (j && Number.isFinite(Number(j.ts))) return Number(j.ts);
  if (j && typeof j.ts === 'string') {
    const parsed = Date.parse(j.ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (j && Number.isFinite(Number(j.t))) return Number(j.t);
  return null;
}

function readRaw(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    const n = Number(raw);
    if (Number.isFinite(n)) return { ts: n, meta: null };
    try {
      const j = JSON.parse(raw);
      const ts = parseJsonTs(j);
      if (Number.isFinite(ts)) return { ts, meta: j };
    } catch {}
    return null;
  } catch {
    return null;
  }
}

function jitter(ms) {
  if (JITTER_PCT <= 0) return ms;
  const delta = ms * JITTER_PCT;
  const off = (Math.random() * 2 - 1) * delta;
  return Math.max(5000, Math.round(ms + off));
}

// ------------------------------------------------------------------------------
// Telegram helpers
// ------------------------------------------------------------------------------

function tgEscape(s = '') {
  return String(s).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
}
function tgBold(s) { return `<b>${tgEscape(s)}</b>`; }
function tgCode(s) { return `<code>${tgEscape(s)}</code>`; }

let notifiedOnce = false;
function tgNotify(msg) {
  try {
    if (ALERT_TG && typeof globalThis.sendTelegramMessage === 'function') {
      globalThis.sendTelegramMessage(msg, { parse_mode: 'HTML' });
    }
  } catch {}
}
function tgNotifyOnce(msg) {
  if (!ALERT_TG) return;
  if (NOTIFY_ONCE && notifiedOnce) return;
  notifiedOnce = true;
  tgNotify(msg);
}

// ------------------------------------------------------------------------------
// Core API
// ------------------------------------------------------------------------------

export function updateHeartbeat(filePath = HEARTBEAT_FILE, extra = {}) {
  try {
    ensureDirFor(filePath);
    const now = Date.now();
    if (JSON_MODE) {
      const payload = {
        ts: now,
        pid: process.pid,
        ppid: process.ppid,
        uptimeSec: Math.floor(process.uptime()),
        host: os.hostname(),
        rssMB: Math.round(process.memoryUsage().rss / 1_048_576),
        ...(DEFAULT_LABEL ? { label: DEFAULT_LABEL } : {}),
        ...extra,
      };
      atomicWrite(filePath, payload);
    } else {
      atomicWrite(filePath, String(now));
    }

    if (((updateHeartbeat.__count = (updateHeartbeat.__count || 0) + 1) % LOG_EVERY) === 0) {
      log(`[Watchdog] 💓 Heartbeat updated -> ${path.basename(filePath)}`, TAG);
    }
  } catch (err) {
    log(`[Watchdog] ❌ Failed to update heartbeat: ${err.message}`, TAG);
  }
}

export const touchHeartbeat = updateHeartbeat;

export function readHeartbeat(filePath = HEARTBEAT_FILE) {
  const row = readRaw(filePath);
  return row ? row.ts : null;
}

export function readHeartbeatMeta(filePath = HEARTBEAT_FILE) {
  const row = readRaw(filePath);
  return row?.meta ?? null;
}

export function getHeartbeatAgeMs(filePath = HEARTBEAT_FILE) {
  const ts = readHeartbeat(filePath);
  return ts ? Date.now() - ts : Number.POSITIVE_INFINITY;
}

export function isHeartbeatStale(thresholdMs = DEFAULT_THRESHOLD_MS, filePath = HEARTBEAT_FILE) {
  return getHeartbeatAgeMs(filePath) > thresholdMs;
}

export function checkHeartbeat(thresholdMs = DEFAULT_THRESHOLD_MS, filePath = HEARTBEAT_FILE) {
  try {
    const row = readRaw(filePath);
    if (!row) {
      log(`[Watchdog] ⚠️ No heartbeat file yet at ${filePath} (first run?)`, TAG);
      tgNotifyOnce(`⚠️ ${tgBold('Watchdog')}: missing heartbeat<br>${tgCode(filePath)}`);
      emitDoctorTelemetrySafe({
        type: 'watchdog_check',
        ok: false,
        reason: 'missing',
        path: filePath,
        ts: Date.now(),
      });
      return { ok: false, ageSec: null, path: filePath, meta: null };
    }

    const age = Date.now() - row.ts;
    const ageSec = Math.round(age / 1000);

    if (age > thresholdMs) {
      log(`[Watchdog] ⚠️ Heartbeat stale (${ageSec}s ago). Restart may be needed.`, TAG);
      const label = row.meta?.label || DEFAULT_LABEL || path.basename(filePath);
      tgNotifyOnce(`⚠️ ${tgBold('Watchdog')}: ${tgBold(label)} stale (${ageSec}s ago)`);

      // 🔁 Optional recovery counter (to detect repeated stale cycles)
      checkHeartbeat.__staleCount = (checkHeartbeat.__staleCount || 0) + 1;
      if (checkHeartbeat.__staleCount >= 3) {
        tgNotifyOnce(`🚨 ${tgBold('Watchdog')}: repeated stale heartbeats (${checkHeartbeat.__staleCount}x) — check daemon health`);
        checkHeartbeat.__staleCount = 0; // reset after alert
      }

      emitDoctorTelemetrySafe({
        type: 'watchdog_check',
        ok: false,
        reason: 'stale',
        ageSec,
        label,
        path: filePath,
        ts: Date.now(),
      });
      return { ok: false, ageSec, path: filePath, meta: row.meta ?? null };
    }

    log(`[Watchdog] ✅ Heartbeat OK (${ageSec}s ago)`, TAG);
    emitDoctorTelemetrySafe({
      type: 'watchdog_check',
      ok: true,
      ageSec,
      path: filePath,
      label: row.meta?.label || DEFAULT_LABEL,
      ts: Date.now(),
    });
    return { ok: true, ageSec, path: filePath, meta: row.meta ?? null };
  } catch (err) {
    log(`[Watchdog] ⚠️ Heartbeat check failed: ${err.message}`, TAG);
    emitDoctorTelemetrySafe({
      type: 'watchdog_check',
      ok: false,
      reason: err.message,
      path: filePath,
      ts: Date.now(),
    });
    return { ok: false, ageSec: null, path: filePath, meta: null };
  }
}

// ------------------------------------------------------------------------------
// Telemetry bridge
// ------------------------------------------------------------------------------

function emitDoctorTelemetrySafe(payload) {
  try {
    if (typeof globalThis.emitDoctorTelemetry === 'function') {
      globalThis.emitDoctorTelemetry(payload);
    }
  } catch {}
}

// ------------------------------------------------------------------------------
// startHeartbeat()
// ------------------------------------------------------------------------------

export function startHeartbeat(arg1 = 60_000, filePathMaybe = HEARTBEAT_FILE, optsMaybe = {}) {
  if (typeof arg1 === 'object' && arg1 !== null) {
    const { file, intervalMs = 60_000, jitter = true, unref = true, label, extra } = arg1;

    const extraFnOrObj = typeof extra === 'function' ? extra : { ...(extra || {}) };
    const mergedExtra = (meta) => ({
      ...(DEFAULT_LABEL ? { label: DEFAULT_LABEL } : {}),
      ...(label ? { label } : {}),
      ...(typeof extraFnOrObj === 'function' ? extraFnOrObj(meta) : extraFnOrObj),
    });

    return _startHeartbeatImpl(intervalMs, file || HEARTBEAT_FILE, {
      jitter,
      unref,
      extra: async () => mergedExtra({}),
    });
  }

  return _startHeartbeatImpl(arg1, filePathMaybe, optsMaybe);
}

function _normalizeExtra(extra) {
  if (typeof extra === 'function') return extra;
  const obj = extra || {};
  return () => ({ ...(DEFAULT_LABEL ? { label: DEFAULT_LABEL } : {}), ...obj });
}

function _startHeartbeatImpl(intervalMs = 60_000, filePath = HEARTBEAT_FILE, { jitter: useJitter = true, unref: doUnref = true, extra } = {}) {
  const extraGetter = _normalizeExtra(extra);

  const write = async () => {
    try {
      const meta = await Promise.resolve().then(() => extraGetter()).catch(() => ({}));
      updateHeartbeat(filePath, meta);
    } catch {
      // handled by updateHeartbeat
    }
  };

  // initial kick
  write();

  const base = Math.max(5000, intervalMs);
  const delay = () => (useJitter ? jitter(base) : base);

  let alive = true;
  (function loop() {
    if (!alive) return;
    const t = setTimeout(async () => {
      if (!alive) return;
      await write();
      loop();
    }, delay());
    if (doUnref && typeof t.unref === 'function') t.unref();
  })();

  log(`[Watchdog] ⏱️ Heartbeat timer started (${base} ms${useJitter ? ', jittered' : ''}${doUnref ? ', unref' : ''})`, TAG);
  return () => { alive = false; };
}

// ------------------------------------------------------------------------------
// Extra: quick status for dashboard or governor
// ------------------------------------------------------------------------------

export function watchdogStatus(thresholdMs = DEFAULT_THRESHOLD_MS, file = HEARTBEAT_FILE) {
  const age = getHeartbeatAgeMs(file);
  return {
    file,
    ageSec: Math.round(age / 1000),
    ok: age < thresholdMs,
    thresholdMs,
    label: DEFAULT_LABEL,
  };
}

// ------------------------------------------------------------------------------
// CLI Mode
// ------------------------------------------------------------------------------

if (import.meta.url) {
  try {
    const thisFile = fileURLToPath(import.meta.url);
    if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(thisFile)) {
      const mode = (process.argv[2] || '').toLowerCase();
      if (mode === 'check') {
        const res = checkHeartbeat();
        console.log(JSON.stringify(res, null, 2));
        process.exit(res.ok ? 0 : 2);
      } else {
        updateHeartbeat();
        console.log(`[Watchdog] Wrote heartbeat to ${HEARTBEAT_FILE}`);
      }
    }
  } catch {
    // ignore CLI detection errors
  }
}

// ------------------------------------------------------------------------------
// End of watchdog.mjs
// ------------------------------------------------------------------------------
