// File: tools/tgProgressPoller.mjs
/**
 * tgProgressPoller.mjs — Progress poller that NEVER instantiates its own Telegram bot.
 * It only imports the singleton side-effect from bot/utils/telegram.mjs and uses
 * globalThis.sendTelegramMessage for notifications.
 */

import '../bot/utils/telegram.mjs'; // ensures singleton guarded initialization (or no-op in send-only mode)

import dotenv from 'dotenv';
dotenv.config({ override: true });

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

/* ───────────────────────── Configuration ───────────────────────── */

const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
const PROGRESS_FILE = process.env.PROGRESS_FILE || path.join(DATA_DIR, 'progress.json');

const POLL_INTERVAL_MS = Math.max(1500, Number(process.env.TG_PROGRESS_POLL_INTERVAL_MS ?? 5000));
const SEND_SUMMARY_ON_START = String(process.env.TG_PROGRESS_SEND_ON_START ?? 'true') === 'true';
const SEND_DIFFS = String(process.env.TG_PROGRESS_SEND_DIFFS ?? 'true') === 'true';
const MAX_DIFF_LINES = Number(process.env.TG_PROGRESS_MAX_DIFF_LINES ?? 12);

const LOCK_PATH = path.join(DATA_DIR, 'tg.progress.poll.lock');
const LOCK_MAX_AGE_MS = Math.max(5 * 60_000, Number(process.env.TG_PROGRESS_LOCK_MAX_AGE_MS ?? 10 * 60_000));

/* ───────────────────────── Helpers ───────────────────────── */

function fileExists(p) { try { fs.accessSync(p, fs.constants.R_OK); return true; } catch { return false; } }
function readJsonSafe(p, fb = null) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fb; } }
function stableStringify(obj) {
  // deterministic stringify for hashing
  const seen = new WeakSet();
  return JSON.stringify(obj, function (k, v) {
    if (v && typeof v === 'object') {
      if (seen.has(v)) return;
      seen.add(v);
      if (!Array.isArray(v)) {
        return Object.keys(v).sort().reduce((a, c) => (a[c] = v[c], a), {});
      }
    }
    return v;
  }, 2);
}
function sha1(s) { return crypto.createHash('sha1').update(String(s)).digest('hex'); }
function escapeHtml(s = '') { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function code(s) { return `<code>${escapeHtml(String(s))}</code>`; }
function bold(s) { return `<b>${escapeHtml(String(s))}</b>`; }
function chunkLines(str, n) { const a = String(str).split('\n'); return a.slice(0, n).join('\n') + (a.length > n ? `\n… (+${a.length - n} lines)` : ''); }

async function notify(html, opts = {}) {
  try {
    await globalThis.sendTelegramMessage?.(html, { parse_mode: 'HTML', ...opts });
  } catch {}
}

/* ───────────────────────── Singleton lock ───────────────────────── */

function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

function acquireLock() {
  try { fs.mkdirSync(path.dirname(LOCK_PATH), { recursive: true }); } catch {}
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
        console.log('[tgProgressPoller] 🔐 Reclaimed stale lock.');
        return true;
      }
      return false;
    } catch {
      try { fs.rmSync(LOCK_PATH, { force: true }); } catch {}
      try {
        const fd3 = fs.openSync(LOCK_PATH, 'wx');
        fs.writeFileSync(fd3, me);
        fs.closeSync(fd3);
        console.log('[tgProgressPoller] 🔐 Reclaimed unreadable lock.');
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

/* ───────────────────────── Diff / Summary formatting ───────────────────────── */

function summarizeProgress(prog) {
  const phases = Array.isArray(prog?.phases) ? prog.phases : [];
  let total = 0, done = 0, inprog = 0, todo = 0;

  for (const ph of phases) {
    for (const t of (ph.tasks || [])) {
      total++;
      if (t.status === 'done') done++;
      else if (t.status === 'in_progress') inprog++;
      else todo++;
    }
  }

  const pct = (n) => total ? ((100 * n) / total).toFixed(1) : '0.0';
  return `📈 ${bold('Progress')}\n` +
         `Total: ${total} | ✅ ${done} (${pct(done)}%) | 🔄 ${inprog} (${pct(inprog)}%) | ⏳ ${todo} (${pct(todo)}%)` +
         (prog?.updated_at ? `\nUpdated: ${escapeHtml(prog.updated_at)}` : '');
}

function computeBriefDiff(prevObj, nextObj) {
  if (!prevObj) return null;
  const prev = new Map(); // id -> status
  const next = new Map();

  for (const p of (prevObj?.phases || [])) for (const t of (p.tasks || [])) if (t?.id) prev.set(t.id, t.status || 'todo');
  for (const p of (nextObj?.phases || [])) for (const t of (p.tasks || [])) if (t?.id) next.set(t.id, t.status || 'todo');

  const changes = [];
  for (const [id, newStatus] of next.entries()) {
    const oldStatus = prev.get(id);
    if (oldStatus && oldStatus !== newStatus) {
      changes.push({ id, from: oldStatus, to: newStatus });
    }
  }
  return changes;
}

/* ───────────────────────── Main poll loop ───────────────────────── */

let lastHash = null;
let lastObj = null;

async function tickOnce() {
  if (!fileExists(PROGRESS_FILE)) return;

  const obj = readJsonSafe(PROGRESS_FILE, null);
  if (!obj) return;

  const s = stableStringify(obj);
  const h = sha1(s);
  if (h === lastHash) return;

  // changed
  const firstRun = lastHash == null;
  const diff = SEND_DIFFS ? computeBriefDiff(lastObj, obj) : null;

  lastHash = h;
  lastObj = obj;

  if (firstRun && !SEND_SUMMARY_ON_START) return;

  let msg = summarizeProgress(obj);
  if (diff && diff.length) {
    const lines = diff.map(d => `• ${code(d.id)}: ${escapeHtml(d.from)} → ${bold(d.to)}`);
    msg += `\n\n🔔 ${bold('Updates')}\n` + chunkLines(lines.join('\n'), MAX_DIFF_LINES);
  }

  await notify(msg);
}

let _timer = null;
function start() {
  console.log('[tgProgressPoller] Starting…');
  if (!acquireLock()) {
    console.log('[tgProgressPoller] Another instance is running. Exiting.');
    return;
  }
  const loop = async () => {
    try { await tickOnce(); } catch (e) { console.error('[tgProgressPoller] tick error:', e?.message || e); }
  };
  _timer = setInterval(loop, POLL_INTERVAL_MS);
  // run one immediately
  loop();
}

function stop() {
  if (_timer) try { clearInterval(_timer); } catch {}
  releaseLock();
}

['SIGINT','SIGTERM','SIGHUP','SIGQUIT','uncaughtException','unhandledRejection'].forEach(ev => {
  process.on(ev, (err) => {
    if (err && (ev === 'uncaughtException' || ev === 'unhandledRejection'))
      console.error('[tgProgressPoller]', ev, err?.message || err);
    stop();
    try { process.exit(0); } catch {}
  });
});

start();

/* 
 * Notes:
 * - This file intentionally does not import or construct node-telegram-bot-api.
 * - All sending is done through globalThis.sendTelegramMessage, which is installed
 *   by ../bot/utils/telegram.mjs (and is a no-op if Telegram is disabled or not configured).
 * - You can control verbosity with:
 *     TG_PROGRESS_SEND_ON_START=true|false
 *     TG_PROGRESS_SEND_DIFFS=true|false
 *     TG_PROGRESS_MAX_DIFF_LINES=12
 *     TG_PROGRESS_POLL_INTERVAL_MS=5000
 */
