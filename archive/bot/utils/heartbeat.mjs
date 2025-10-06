// File: bot/utils/heartbeat.mjs
//
// Robust heartbeat writer with atomic updates, env-driven defaults, and safe teardown.
//
// ✅ Patch highlights vs. your version:
// - Atomic writes (tmp → rename) to avoid partial/corrupt reads
// - JSON payload by default (ts, t, pid, label, hostname, uptimeSec, rssMB)
//   • Back-compat: set HEARTBEAT_FORMAT=number to write plain Date.now()
// - Env-driven defaults + options override (file/label/interval/jitter/format)
// - Writes immediately on start (configurable) and optionally on stop
// - Creates parent directory recursively
// - Timer .unref() so it won’t keep the process alive
// - Small, dependency-free; falls back to console logging only
//
// Env knobs (all optional):
//   HEARTBEAT_FILE=./data/heartbeat.json
//   HEARTBEAT_LABEL=hb
//   HEARTBEAT_INTERVAL_MS=60000
//   HEARTBEAT_JITTER_MS=0
//   HEARTBEAT_FORMAT=json            # json | number
//
// API:
//   touchHeartbeat(fileOrOpts, opts?) -> boolean
//   startHeartbeat({ file, label, intervalMs, jitterMs, format, writeOnStart, writeOnStop, unref }) -> () => void
//   readHeartbeat(file) -> { json|number|null }
//
// Notes:
// - Readers may rely on file mtime or parse JSON content; both are supported.
// - JSON keeps the file human-inspectable while remaining tiny.

import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';

// ---------- internals ----------
const ENV_FILE       = process.env.HEARTBEAT_FILE || './data/heartbeat.json';
const ENV_LABEL      = process.env.HEARTBEAT_LABEL || 'hb';
const ENV_INTERVAL   = Number.isFinite(Number(process.env.HEARTBEAT_INTERVAL_MS))
  ? Number(process.env.HEARTBEAT_INTERVAL_MS) : 60_000;
const ENV_JITTER     = Number.isFinite(Number(process.env.HEARTBEAT_JITTER_MS))
  ? Number(process.env.HEARTBEAT_JITTER_MS) : 0;
const ENV_FORMAT     = (process.env.HEARTBEAT_FORMAT || 'json').toLowerCase(); // json|number

function resolveFile(p) {
  return path.resolve(String(p || ENV_FILE));
}

function ensureDirSync(file) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch {}
}

function atomicWriteSync(file, text) {
  try {
    ensureDirSync(file);
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
    return true;
  } catch { /* fallback */ }
  try {
    // Last resort: direct write
    fs.writeFileSync(file, text);
    return true;
  } catch {
    return false;
  }
}

function buildPayload({ label, format = ENV_FORMAT } = {}) {
  const nowMs = Date.now();
  if (String(format).toLowerCase() === 'number') return String(nowMs);

  const rssMB = Math.round((process.memoryUsage?.().rss || 0) / (1024 * 1024));
  const obj = {
    ts: new Date(nowMs).toISOString(),
    t: nowMs,
    pid: process.pid,
    ppid: process.ppid,
    label: label || ENV_LABEL,
    hostname: os.hostname?.() || 'unknown',
    uptimeSec: Math.round(process.uptime?.() || 0),
    rssMB,
  };
  return JSON.stringify(obj);
}

function jitter(ms, jitterMs) {
  const j = Math.max(0, Number(jitterMs) || 0);
  if (!j) return 0;
  return Math.floor(Math.random() * (j + 1));
}

// ---------- public API ----------

/**
 * touchHeartbeat
 * Back-compat: touchHeartbeat(file) → writes with env/default format.
 * Extended:    touchHeartbeat({ file, label, format }) or (file, { label, format })
 * Returns true on success, false on failure.
 */
export function touchHeartbeat(fileOrOpts, maybeOpts = {}) {
  const opts = (typeof fileOrOpts === 'object' && fileOrOpts && !('length' in fileOrOpts))
    ? fileOrOpts
    : { file: fileOrOpts, ...maybeOpts };

  const file   = resolveFile(opts.file || ENV_FILE);
  const label  = opts.label || ENV_LABEL;
  const format = (opts.format || ENV_FORMAT).toLowerCase();

  const payload = buildPayload({ label, format });
  return atomicWriteSync(file, payload);
}

/**
 * startHeartbeat
 * Starts a timer that writes the heartbeat file on interval.
 * Returns a stop() function that clears the timer and (optionally) writes once more.
 */
export function startHeartbeat({
  file = ENV_FILE,
  label = ENV_LABEL,
  intervalMs = ENV_INTERVAL,
  jitterMs = ENV_JITTER,
  format = ENV_FORMAT,
  writeOnStart = true,
  writeOnStop = true,
  unref = true,
} = {}) {
  const target = resolveFile(file);

  if (writeOnStart) touchHeartbeat({ file: target, label, format });

  const id = setInterval(() => {
    // optional stagger to avoid synchronized writes across many procs
    const wait = jitter(intervalMs, jitterMs);
    if (wait > 0) {
      setTimeout(() => { touchHeartbeat({ file: target, label, format }); }, wait);
    } else {
      touchHeartbeat({ file: target, label, format });
    }
  }, Math.max(500, Number(intervalMs) || ENV_INTERVAL));

  // Don’t keep process alive just for the heartbeat
  if (unref) id.unref?.();

  // Keep console log (back-compat with your dashboards)
  // eslint-disable-next-line no-console
  console.log(
    `[heartbeat:${label}] ticking every ${intervalMs}ms` +
    (jitterMs ? ` ±${jitterMs}ms` : '') +
    ` -> ${target} (${format})`
  );

  const stop = () => {
    clearInterval(id);
    if (writeOnStop) touchHeartbeat({ file: target, label, format });
  };

  // Optional final flush on exit signals
  const onExit = () => { try { stop(); } catch {} };
  process.once?.('SIGINT', onExit);
  process.once?.('SIGTERM', onExit);
  process.once?.('beforeExit', onExit);

  return stop;
}

/**
 * readHeartbeat(file): convenience helper for dashboards/tests.
 * - Parses JSON payload if present; falls back to number if plain content.
 * - Returns parsed object, number (ms), or null on error/absent.
 */
export async function readHeartbeat(file = ENV_FILE) {
  try {
    const p = resolveFile(file);
    const buf = await fsp.readFile(p, 'utf8');
    const s = String(buf || '').trim();
    if (!s) return null;
    // Try JSON first
    try { return JSON.parse(s); } catch {}
    // Try number
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export default { touchHeartbeat, startHeartbeat, readHeartbeat };
