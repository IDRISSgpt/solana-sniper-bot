// File: bot/utils/logger.mjs
// Lightweight logger with file rotation, JSON/pretty output, colorized console,
// rate-limited repeats, and handy utilities.
//
// ✅ Patches in this version:
// - Safe object logging (auto-stringify); optional message truncation via LOG_TRUNCATE_BYTES
// - Tail across rotated files (.1, .2, …) so /logs works even right after rotation
// - Optional console capture (LOG_CAPTURE_CONSOLE=true) without recursion
// - Runtime-tunable console/file levels + scoped loggers remain compatible
// - PM2-aware default prefix when LOG_PREFIX is not set
// - Optional suppression regex (LOG_SUPPRESS_REGEX) to drop noisy lines
//
// Env knobs (all optional):
//   LOG_FILE=logs/sniper.log
//   LOG_ROTATE_MAX_BYTES=5242880
//   LOG_ROTATE_KEEP=3
//   LOG_LEVEL=debug|info|warn|error           (console threshold)
//   LOG_FILE_MIN_LEVEL=debug|info|warn|error  (file threshold)
//   LOG_JSON=true|false                       (JSON lines to file)
//   LOG_STDOUT=true|false                     (write to console)
//   LOG_COLOR=true|false                      (force color on/off)
//   LOG_PREFIX="SHARD-1"                      (prefix every line; PM2 name used if absent)
//   LOG_TRUNCATE_BYTES=0                      (truncate long messages; 0=off)
//   LOG_CAPTURE_CONSOLE=true|false            (route console.* through this logger)
//   LOG_SUPPRESS_REGEX="WS close 1006|nonce too low"  (drop matching lines)
//   LOG_SUPPRESS_FLAGS="i"                    (flags for the regex; default "i")
//   LOG_SUPPRESS_TARGET=both|console|file     (where to suppress; default "both")

import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { performance } from 'node:perf_hooks';
dotenv.config();

/* -------------------------------- Config -------------------------------- */
const DEFAULT_LOG_PATH = path.join('logs', 'sniper.log'); // matches /logs command
const LOG_PATH = path.resolve(process.env.LOG_FILE || DEFAULT_LOG_PATH);

// Size-based rotation
const ROTATE_MAX_BYTES = Number.isFinite(Number(process.env.LOG_ROTATE_MAX_BYTES))
  ? Number(process.env.LOG_ROTATE_MAX_BYTES)
  : 5 * 1024 * 1024; // 5 MB
const ROTATE_KEEP = Math.max(
  1,
  Number.isFinite(Number(process.env.LOG_ROTATE_KEEP)) ? Number(process.env.LOG_ROTATE_KEEP) : 3
);

// Levels
const LEVELS = /** @type {const} */ (['debug', 'info', 'warn', 'error']);
const toLevel = (v, d) => {
  const s = String(v ?? '').toLowerCase();
  return LEVELS.includes(s) ? s : d;
};

// Console threshold (env or defaults)
let CONSOLE_LEVEL = toLevel(process.env.LOG_LEVEL, 'info');
// File threshold (env or defaults)
let FILE_LEVEL = toLevel(process.env.LOG_FILE_MIN_LEVEL, 'debug');

// Output format & console
const LOG_JSON = String(process.env.LOG_JSON ?? 'false') === 'true';
const WANT_STDOUT = String(process.env.LOG_STDOUT ?? 'true') === 'true';

// Color: only when TTY unless forced via LOG_COLOR=true/false
const ENV_COLOR = process.env.LOG_COLOR?.toLowerCase?.();
const COLOR_ENABLED = ENV_COLOR === 'true'
  ? true
  : ENV_COLOR === 'false'
    ? false
    : Boolean(process.stdout?.isTTY);

// PM2-aware default prefix if LOG_PREFIX is not provided
function detectDefaultPrefix() {
  const envPref = String(process.env.LOG_PREFIX ?? '').trim();
  if (envPref) return envPref;
  const pm2Name =
    process.env.PM2_PROCESS_NAME ||
    process.env.name ||
    process.env.NODE_APP_INSTANCE ||
    '';
  if (pm2Name) return pm2Name;
  const script = process.argv?.[1] ? path.basename(process.argv[1]) : '';
  return script ? script.replace(/\.(mjs|cjs|js)$/i, '') : '';
}
let LOG_PREFIX = detectDefaultPrefix();

// Optional truncation (protects logs from megabyte payloads)
const TRUNCATE_BYTES = Number.isFinite(Number(process.env.LOG_TRUNCATE_BYTES))
  ? Math.max(0, Number(process.env.LOG_TRUNCATE_BYTES))
  : 0;

// Optional console capture (without recursion)
const CAPTURE_CONSOLE = String(process.env.LOG_CAPTURE_CONSOLE ?? 'false') === 'true';

// Optional suppression regex (drop matching lines)
const SUPPRESS_RE = (() => {
  const raw = process.env.LOG_SUPPRESS_REGEX;
  if (!raw) return null;
  try { return new RegExp(raw, process.env.LOG_SUPPRESS_FLAGS || 'i'); }
  catch { return null; }
})();
const SUPPRESS_TARGET = String(process.env.LOG_SUPPRESS_TARGET || 'both').toLowerCase();

/* --------------------------- Ensure directory ---------------------------- */
try {
  const logsDir = path.dirname(LOG_PATH);
  if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
} catch { /* ignore */ }

/* -------------------------- Level helpers -------------------------------- */
const LEVEL_NUM = { debug:0, info:1, warn:2, error:3 };
const levelNum = (lvl) => LEVEL_NUM[lvl] ?? 0;
const minConsole = () => levelNum(CONSOLE_LEVEL);
const minFile = () => levelNum(FILE_LEVEL);

function inferLevelFromTagOrMsg(tag, message) {
  const t = String(tag || '').toUpperCase();
  const m = String(message || '');
  if (t === 'ERROR' || m.includes('❌') || /\berror\b/i.test(m)) return 'error';
  if (t === 'WARN' || m.includes('⚠️') || m.includes('⛔')) return 'warn';
  // Common tags → info
  if (['BUY','SELL','POOL','QUOTE','MINT','LP','HONEYPOT','PAUSE','REJECT','GIVEUP','FALLBACK','PUMP','TX','RACE','RATE'].includes(t)) {
    return 'info';
  }
  return 'debug';
}

/* -------------------------- String helpers ------------------------------- */
function stringifySafe(x) {
  if (x == null) return '';
  if (typeof x === 'string') return x;
  try { return JSON.stringify(x); } catch { return String(x); }
}
function truncateIfNeeded(s) {
  if (!TRUNCATE_BYTES || !s) return s;
  const buf = Buffer.from(String(s));
  if (buf.length <= TRUNCATE_BYTES) return s;
  const cut = buf.subarray(0, Math.max(0, TRUNCATE_BYTES - 1)).toString();
  return `${cut}…[+${buf.length - TRUNCATE_BYTES}B]`;
}
function isSuppressed(msg, target) {
  if (!SUPPRESS_RE) return false;
  try {
    if (!SUPPRESS_RE.test(msg)) return false;
    const tgt = String(target || 'both').toLowerCase();
    // ✅ Correct semantics: check configured SUPPRESS_TARGET against the call site
    return SUPPRESS_TARGET === 'both' || SUPPRESS_TARGET === tgt;
  } catch { return false; }
}

/* ----------------------------- Rotation ---------------------------------- */
function rotateIfNeeded() {
  try {
    if (!fs.existsSync(LOG_PATH)) return;
    const { size } = fs.statSync(LOG_PATH);
    if (size < ROTATE_MAX_BYTES) return;

    // Remove the oldest if it exists (to make room)
    const oldest = `${LOG_PATH}.${ROTATE_KEEP}`;
    if (fs.existsSync(oldest)) {
      try { fs.unlinkSync(oldest); } catch { /* ignore */ }
    }

    // Shift: .(n-1) -> .n
    for (let i = ROTATE_KEEP - 1; i >= 1; i--) {
      const src = `${LOG_PATH}.${i}`;
      const dst = `${LOG_PATH}.${i + 1}`;
      if (fs.existsSync(dst)) { try { fs.unlinkSync(dst); } catch {} }
      if (fs.existsSync(src)) { try { fs.renameSync(src, dst); } catch {} }
    }

    // Base -> .1
    if (fs.existsSync(`${LOG_PATH}.1`)) { try { fs.unlinkSync(`${LOG_PATH}.1`); } catch {} }
    try { fs.renameSync(LOG_PATH, `${LOG_PATH}.1`); } catch {}
  } catch { /* ignore rotation errors */ }
}

/* ----------------------------- Emitters ---------------------------------- */
function fmtPrefix(tag) {
  const parts = [];
  if (LOG_PREFIX) parts.push(`[${LOG_PREFIX}]`);
  if (tag) parts.push(`[${String(tag).toUpperCase()}]`);
  return parts.length ? parts.join(' ') + ' ' : '';
}

function fmtLine(ts, level, tag, message) {
  return `[${ts}] [${level.toUpperCase()}] ${fmtPrefix(tag)}${message}\n`;
}

function jsonLine(ts, level, tag, message) {
  const obj = {
    ts,
    level,
    tag: tag || undefined,
    msg: message,
    ...(LOG_PREFIX ? { prefix: LOG_PREFIX } : {}),
    pid: process.pid,
  };
  return JSON.stringify(obj) + '\n';
}

function writeFile(level, tag, messageRaw) {
  if (levelNum(level) < minFile()) return;

  const normalized = stringifySafe(messageRaw);
  if (isSuppressed(normalized, 'file')) return;

  try {
    rotateIfNeeded();
    const ts = new Date().toISOString();
    const message = truncateIfNeeded(normalized);
    const line = LOG_JSON ? jsonLine(ts, level, tag, message) : fmtLine(ts, level, tag, message);
    fs.appendFileSync(LOG_PATH, line);
  } catch (err) {
    try { ORIG_CONSOLE.error?.(`[logger] ❌ Failed to write to ${LOG_PATH}: ${err?.message || err}`); } catch {}
  }
}

function colorize(level, text) {
  if (!COLOR_ENABLED) return text;
  switch (level) {
    case 'error': return `\x1b[31m${text}\x1b[0m`; // red
    case 'warn':  return `\x1b[33m${text}\x1b[0m`; // yellow
    case 'info':  return `\x1b[32m${text}\x1b[0m`; // green
    default:      return text;                      // plain
  }
}

/* ---- keep originals so console capture won’t recurse ---- */
const ORIG_CONSOLE = {
  log: console.log.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
  info: console.info?.bind(console) || console.log.bind(console),
  debug: console.debug?.bind(console) || console.log.bind(console),
};

function writeConsole(level, tag, messageRaw) {
  if (!WANT_STDOUT) return;
  if (levelNum(level) < minConsole()) return;

  const normalized = stringifySafe(messageRaw);
  if (isSuppressed(normalized, 'console')) return;

  const ts = new Date().toISOString();
  const msg = truncateIfNeeded(normalized);
  const line = fmtLine(ts, level, tag, msg).trim();
  const colored = colorize(level, line);

  if (level === 'error')      ORIG_CONSOLE.error(colored);
  else if (level === 'warn')  ORIG_CONSOLE.warn(colored);
  else if (level === 'info')  ORIG_CONSOLE.info(colored);
  else                        ORIG_CONSOLE.debug(colored);
}

/* ----------------------------- logOnce cache ------------------------------ */
const _onceMap = new Map();
const _now = () => Date.now();

/**
 * Rate-limit a repeating line by key for `ttlMs`.
 * @param {string} key
 * @param {() => {message:any, tag?:string, level?:'debug'|'info'|'warn'|'error'}} supplier
 * @param {number} ttlMs
 */
export function logOnce(key, supplier, ttlMs = 3000) {
  const last = _onceMap.get(key) || 0;
  const now = _now();
  if (now - last < ttlMs) return;
  _onceMap.set(key, now);
  try {
    const { message, tag = '', level } = supplier() || {};
    if (message == null) return;
    if (level) {
      writeFile(level, tag, message);
      writeConsole(level, tag, message);
    } else {
      const lvl = inferLevelFromTagOrMsg(tag, message);
      writeFile(lvl, tag, message);
      writeConsole(lvl, tag, message);
    }
  } catch {}
}

/* --------------------------------- API ----------------------------------- */
export function log(message, tag = '') {
  const level = inferLevelFromTagOrMsg(tag, message);
  writeFile(level, tag, message);
  writeConsole(level, tag, message);
}

export const debug = (msg, tag = '') => { writeFile('debug', tag, msg); writeConsole('debug', tag, msg); };
export const info  = (msg, tag = '') => { writeFile('info',  tag, msg); writeConsole('info',  tag, msg); };
export const warn  = (msg, tag = '') => { writeFile('warn',  tag, msg); writeConsole('warn',  tag, msg); };
export const error = (msg, tag = '') => { writeFile('error', tag, msg); writeConsole('error', tag, msg); };

export function getLogPath() { return LOG_PATH; }

/**
 * Efficient tail reader: returns the last `n` lines, scanning the base file,
 * then .1, .2, … if needed (newest first). Handles rotation nicely.
 */
export function tailLines(n = 15) {
  const want = Math.max(1, n | 0);
  const chunks = [];

  function readTailFrom(file) {
    try {
      if (!fs.existsSync(file)) return [];
      const stat = fs.statSync(file);
      if (!stat.size) return [];
      const windowBytes = Math.max(8 * 1024, Math.min(256 * 1024, stat.size));
      const start = Math.max(0, stat.size - windowBytes);

      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.allocUnsafe(windowBytes);
        const { bytesRead } = fs.readSync(fd, buf, 0, windowBytes, start);
        const slice = buf.subarray(0, bytesRead).toString('utf8');
        const lines = slice.trimEnd().split('\n');
        return lines;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return [];
    }
  }

  // Start with freshest (base), then .1, .2 ... until enough
  chunks.push(...readTailFrom(LOG_PATH));
  for (let i = 1; chunks.length < want && i <= ROTATE_KEEP; i++) {
    chunks.unshift(...readTailFrom(`${LOG_PATH}.${i}`)); // older lines to the front
    if (chunks.length >= want) break;
  }

  return chunks.slice(-want).join('\n');
}

/* ------------------------ Runtime tuning helpers ------------------------- */
export function setConsoleLevel(level) {
  const next = toLevel(level, CONSOLE_LEVEL);
  CONSOLE_LEVEL = next;
  return CONSOLE_LEVEL;
}
export function setFileLevel(level) {
  const next = toLevel(level, FILE_LEVEL);
  FILE_LEVEL = next;
  return FILE_LEVEL;
}
export function setLogPrefix(prefix) {
  LOG_PREFIX = String(prefix ?? '').trim();
  return LOG_PREFIX;
}

/**
 * Time a synchronous or async function and log the duration.
 * @param {string} tag
 * @param {string} label
 * @param {() => any | Promise<any>} fn
 */
export async function timeIt(tag, label, fn) {
  const t0 = performance?.now?.() ?? Date.now();
  try {
    return await fn();
  } finally {
    const t1 = performance?.now?.() ?? Date.now();
    const ms = (t1 - t0).toFixed(1);
    info(`${label} took ${ms}ms`, tag);
  }
}
export const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/* -------------------------- Console capture (opt) ------------------------ */
// If enabled, hook console.* and route through this logger without recursion.
if (CAPTURE_CONSOLE) {
  try {
    console.log   = (...a) => info(a.length > 1 ? a.map(stringifySafe).join(' ') : stringifySafe(a[0]));
    console.info  = (...a) => info(a.length > 1 ? a.map(stringifySafe).join(' ') : stringifySafe(a[0]));
    console.warn  = (...a) => warn(a.length > 1 ? a.map(stringifySafe).join(' ') : stringifySafe(a[0]));
    console.error = (...a) => error(a.length > 1 ? a.map(stringifySafe).join(' ') : stringifySafe(a[0]));
    console.debug = (...a) => debug(a.length > 1 ? a.map(stringifySafe).join(' ') : stringifySafe(a[0]));
  } catch {
    // ignore capture errors
  }
}
