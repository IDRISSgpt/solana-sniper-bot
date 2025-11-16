// File: bot/utils/botStatus.mjs
// Process-safe bot pause state with persistence + optional timed pauses.
//
// Keeps the old API:
//   - pauseBot()
//   - resumeBot()
//   - isBotPaused()
//
// Adds (optional) helpers:
//   - pauseFor(ms, reason?)
//   - pauseUntil(timestampOrDate, reason?)
//   - getBotStatus()

import fs from 'fs';
import path from 'path';
import { log } from './logger.mjs';

const DATA_DIR   = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
const STATE_FILE = path.join(DATA_DIR, 'bot.status.json');

// ---- in-memory cache (auto-refreshed) ----
let _state = {
  paused: false,
  reason: null,
  until: 0,                // ms epoch; 0 = indefinite
  updatedAt: null,
};
let _lastReadAt = 0;
const READ_CACHE_MS = 1000; // don’t hammer disk

function ensureDir() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}
}

function atomicWrite(file, obj) {
  try {
    ensureDir();
    const tmp = path.join(DATA_DIR, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    try { fs.fsyncSync(fs.openSync(tmp, 'r')); } catch {}
    fs.renameSync(tmp, file);
  } catch (e) {
    // best-effort fallback
    try { fs.writeFileSync(file, JSON.stringify(obj, null, 2)); } catch {}
  }
}

function readState(force = false) {
  if (!force && Date.now() - _lastReadAt < READ_CACHE_MS) return _state;
  _lastReadAt = Date.now();
  try {
    const txt = fs.readFileSync(STATE_FILE, 'utf8');
    const j = JSON.parse(txt);
    if (j && typeof j.paused === 'boolean') {
      _state = {
        paused: !!j.paused,
        reason: j.reason ?? null,
        until: Number(j.until || 0) || 0,
        updatedAt: j.updatedAt || null,
      };
      // auto-unpause if timed pause expired
      if (_state.paused && _state.until && Date.now() >= _state.until) {
        _state.paused = false;
        _state.reason = null;
        _state.until = 0;
        _state.updatedAt = new Date().toISOString();
        atomicWrite(STATE_FILE, _state);
      }
    }
  } catch {
    // file may not exist yet; keep current memory state
  }
  return _state;
}

function writeState(next) {
  _state = { ..._state, ...next, updatedAt: new Date().toISOString() };
  atomicWrite(STATE_FILE, _state);
}

// ------------------ Public API ------------------

export function pauseBot(reasonOrMs) {
  // Back-compat: pause indefinitely when no arg is given
  if (typeof reasonOrMs === 'number' && Number.isFinite(reasonOrMs) && reasonOrMs > 0) {
    // treat as timed pause in ms
    return pauseFor(reasonOrMs, 'timed pause');
  }
  readState(true);
  writeState({ paused: true, reason: typeof reasonOrMs === 'string' ? reasonOrMs : null, until: 0 });
  log('[BOT STATUS] ⏸️ Bot is now paused' + (reasonOrMs ? ` — ${reasonOrMs}` : ''));
}

export function resumeBot() {
  readState(true);
  writeState({ paused: false, reason: null, until: 0 });
  log('[BOT STATUS] ▶️ Bot resumed');
}

export function isBotPaused() {
  const s = readState(false);
  return !!s.paused;
}

// -------- Optional helpers (safe to import even if unused) --------

export function pauseFor(ms, reason = 'timed pause') {
  const until = Date.now() + Math.max(1, Number(ms) | 0);
  readState(true);
  writeState({ paused: true, reason, until });
  const secs = Math.round(ms / 1000);
  log(`[BOT STATUS] ⏸️ Bot paused for ${secs}s` + (reason ? ` — ${reason}` : ''));
}

export function pauseUntil(tsOrDate, reason = 'until timestamp') {
  const until =
    tsOrDate instanceof Date ? tsOrDate.getTime() : Math.max(0, Number(tsOrDate) | 0);
  readState(true);
  writeState({ paused: true, reason, until });
  log(`[BOT STATUS] ⏸️ Bot paused until ${new Date(until).toISOString()}${reason ? ` — ${reason}` : ''}`);
}

export function getBotStatus() {
  const s = readState(false);
  return {
    paused: s.paused,
    reason: s.reason,
    until: s.until,
    untilIso: s.until ? new Date(s.until).toISOString() : null,
    updatedAt: s.updatedAt,
    file: STATE_FILE,
  };
}

export default { pauseBot, resumeBot, isBotPaused, pauseFor, pauseUntil, getBotStatus };
