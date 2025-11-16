// File: scripts/telegram-poller.mjs
// Safe runner for the Telegram poller. Does nothing unless explicitly enabled.
// Enable by setting TELEGRAM_STANDALONE_POLLER=true
// Also respects TELEGRAM_DISABLE / TELEGRAM_SEND_ONLY / TG_DISABLE_POLLING

import 'dotenv/config';
import fs from 'fs';
import path from 'path';

const truthy = v => ['1','true','yes','on'].includes(String(v ?? '').toLowerCase());
const falsy  = v => ['0','false','no','off'].includes(String(v ?? '').toLowerCase());

const STANDALONE = truthy(process.env.TELEGRAM_STANDALONE_POLLER); // default OFF
const DISABLED =
  !STANDALONE ||
  truthy(process.env.TELEGRAM_DISABLE) ||
  truthy(process.env.TELEGRAM_SEND_ONLY) ||
  truthy(process.env.TG_DISABLE_POLLING);

const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
const LOCK_PATH = path.join(DATA_DIR, 'telegram.standalone.poll.lock');
const LOCK_MAX_AGE_MS = Math.max(5 * 60_000, Number(process.env.TG_PROGRESS_LOCK_MAX_AGE_MS ?? 10 * 60_000));

function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
function ensureDir(p) { try { fs.mkdirSync(path.dirname(p), { recursive: true }); } catch {} }

function acquireLock() {
  ensureDir(LOCK_PATH);
  const me = String(process.pid);
  try {
    const fd = fs.openSync(LOCK_PATH, 'wx');
    fs.writeFileSync(fd, me);
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (e?.code !== 'EEXIST') return false;
    try {
      const raw = (fs.readFileSync(LOCK_PATH, 'utf8') || '').trim();
      const oldPid = Number(raw);
      const st = fs.statSync(LOCK_PATH);
      const tooOld = Date.now() - (st.mtimeMs || st.ctimeMs || 0) > LOCK_MAX_AGE_MS;
      if (!Number.isFinite(oldPid) || !pidAlive(oldPid) || tooOld) {
        try { fs.rmSync(LOCK_PATH, { force: true }); } catch {}
        const fd2 = fs.openSync(LOCK_PATH, 'wx');
        fs.writeFileSync(fd2, me);
        fs.closeSync(fd2);
        console.log('[runner] 🔐 Reclaimed stale poll lock.');
        return true;
      }
      return false;
    } catch {
      try { fs.rmSync(LOCK_PATH, { force: true }); } catch {}
      try {
        const fd3 = fs.openSync(LOCK_PATH, 'wx');
        fs.writeFileSync(fd3, me);
        fs.closeSync(fd3);
        console.log('[runner] 🔐 Reclaimed unreadable poll lock.');
        return true;
      } catch { return false; }
    }
  }
}

function releaseLock() {
  try {
    const raw = (fs.readFileSync(LOCK_PATH, 'utf8') || '').trim();
    if (raw === String(process.pid)) fs.rmSync(LOCK_PATH, { force: true });
  } catch {}
}

function exitNow(code = 0, reason = '') {
  if (reason) console.log(`[runner] ${reason}`);
  releaseLock();
  process.exit(code);
}

if (DISABLED) {
  exitNow(0, 'Telegram standalone poller disabled — exiting');
}

// Optional sanity: if no token is set, do nothing unless explicitly overridden
if (!process.env.TELEGRAM_BOT_TOKEN && !truthy(process.env.TELEGRAM_ALLOW_NO_TOKEN)) {
  exitNow(0, 'No TELEGRAM_BOT_TOKEN set — exiting (set TELEGRAM_ALLOW_NO_TOKEN=true to bypass)');
}

// Single-instance guard (important with PM2)
if (!acquireLock()) {
  exitNow(0, 'Another Telegram standalone poller instance holds the lock — exiting');
}

console.log('[runner] Starting standalone Telegram poller (explicit opt-in)…');

// Lazy import so we don’t create side-effects unless enabled
let mod;
try {
  mod = await import('../bot/utils/telegramBot.mjs');
} catch (e) {
  exitNow(1, `Failed to import telegramBot.mjs: ${e?.message || e}`);
}

// If the module self-inits, we’re done. If it exposes a starter, call it.
const starter =
  mod.initTelegramBot ||
  mod.startTelegramBot ||
  mod.startPolling ||
  mod.start ||
  (typeof mod.default === 'function' ? mod.default : null);

(async () => {
  try {
    if (typeof starter === 'function') {
      console.log('[runner] invoking', starter.name || 'starter');
      await starter();
    } else {
      console.log('[runner] module import only; assuming self-initialization');
    }
  } catch (e) {
    exitNow(1, `Starter threw: ${e?.message || e}`);
  }
})();

// Keep alive in case the module attached timers/listeners
const keepAlive = setInterval(() => {}, 1 << 30);

// Graceful shutdown
['SIGINT','SIGTERM','SIGHUP','SIGQUIT','uncaughtException','unhandledRejection'].forEach(ev => {
  process.on(ev, (err) => {
    if (err && (ev === 'uncaughtException' || ev === 'unhandledRejection')) {
      console.error('[runner]', ev, err?.message || err);
    }
    try { clearInterval(keepAlive); } catch {}
    exitNow(0, 'Shutting down…');
  });
});
