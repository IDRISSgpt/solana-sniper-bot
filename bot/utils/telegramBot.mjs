// File: bot/utils/telegramBot.mjs
// Telegram bot utilities + command handlers (single-poller, anti-spam, helpers)
//
// ADDED (minimal):
// - export { telegramEmitter } for inbound command events
// - export { isAdmin } via env allowlist
// - Safe routing of parsed commands to doctor.handleTelegramCommand (if present)
// - Avoid duplicate /status replies if doctor is available
// - Safe local fallback for /unpark when doctor is unavailable

import '../commands/registerProgress.mjs';

import dotenv from 'dotenv';
dotenv.config({ override: true });

import TelegramBot from 'node-telegram-bot-api';
import fs from 'fs';
import path from 'path';
import dns from 'node:dns';
import os from 'node:os';
import { Connection, clusterApiUrl, PublicKey } from '@solana/web3.js';
import { getHoldings } from './holdings.mjs';
import { getTrades } from './pnlTracker.mjs'; // kept for fallback math
import { pauseBot, resumeBot, isBotPaused } from './botStatus.mjs';
// FIX: use named import for getKeypair (matches other modules)
import { getKeypair, getWalletBalance } from './wallet.mjs';
import { jFetch } from './http.mjs';

// ✅ Positions store (primary source of truth)
import { listOpen as listOpenPositions, recordSell as recordSellPosition } from '../../tools/positionsStore.mjs';

/* ──────────────── ADDED: EventEmitter + exports + doctor routing ─────────────── */
import { EventEmitter } from 'events';
export const telegramEmitter = (globalThis.__telegramEmitter ||= new EventEmitter());

// Admin allowlist helper (exported)
const ADMIN_CHAT_IDS = (process.env.ADMIN_CHAT_IDS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const ADMIN_USERNAMES = (process.env.ADMIN_USERNAMES || '')
  .split(',')
  .map(s => s.trim().toLowerCase())
  .filter(Boolean);
export function isAdmin(from) {
  if (!from) return false;
  if (!ADMIN_CHAT_IDS.length && !ADMIN_USERNAMES.length) return true;
  if (from.id && ADMIN_CHAT_IDS.includes(String(from.id))) return true;
  if (from.username && ADMIN_USERNAMES.includes(String(from.username).toLowerCase())) return true;
  return false;
}

/* ---------------- Singleton poller lock (only one process polls) ---------------- */
const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}
const TG_LOCK = path.join(DATA_DIR, 'telegram.poll.lock');
const TG_LOCK_MAX_AGE_MS = Number(process.env.TG_LOCK_MAX_AGE_MS ?? 10 * 60 * 1000); // 10 min

// Ensure a global HTML-safe sender exists before anything tries to use it
(async () => {
  try {
    if (!globalThis.sendTelegramMessage) {
      try {
        const t = await import('./telegram.mjs');
        globalThis.sendTelegramMessage =
          t.sendTelegramMessageSafe || t.sendTelegramMessage || (msg => Promise.resolve());
      } catch {
        globalThis.sendTelegramMessage = globalThis.sendTelegramMessage || (msg => Promise.resolve());
      }
    }
  } catch {}
})();

/* ───── Local fallback for /unpark if doctor is unavailable ───── */
async function unparkMintLocal(mintRaw) {
  const mint = String(mintRaw || '').trim();
  if (!mint) return 'Usage: /unpark <mint>';
  const file = path.join(DATA_DIR, 'notTradable.json');
  const tmp = file + '.tmp';
  try {
    const map = (() => {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
    })();
    if (!map || !Object.prototype.hasOwnProperty.call(map, mint)) {
      return `ℹ️ ${mint} was not parked`;
    }
    delete map[mint];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2));
    fs.renameSync(tmp, file);
    return `✅ Unparked ${mint}`;
  } catch (e) {
    return `❌ Unpark failed for ${mint}: ${e?.message || 'error'}`;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

/* -------- Route parsed commands to doctor if available (with admin gate) -------- */
(async () => {
  try {
    // IMPORTANT: path points to the real doctor script from bot/utils/*
    const doctor = await import('../../scripts/doctor.mjs').catch(() => null);
    const hasDoctor = !!(doctor && typeof doctor.handleTelegramCommand === 'function');
    globalThis.__doctorAvailable = hasDoctor;

    telegramEmitter.on('command', async ({ command, args, from }) => {
      try {
        const cmd = String(command || '').trim().toLowerCase();
        // Admin gate for /unpark (blocks forwarding if unauthorized)
        if (cmd === '/unpark' || cmd.startsWith('/unpark@')) {
          if (!isAdmin(from)) {
            try {
              await globalThis.sendTelegramMessage?.('<b>Denied</b> you are not authorized to run /unpark', { maxLen: 400 });
            } catch {}
            console.warn(`[TG][UNPARK_DENIED] by ${from?.id || from?.username}`);
            return;
          }
          console.info(`[TG][UNPARK] requested by ${from?.id || from?.username} mint=${args?.[0] || '<none>'}`);
        }

        if (hasDoctor) {
          // Forward to doctor for /status and /unpark (doctor ignores others)
          await doctor.handleTelegramCommand(command, args, from);
          return;
        }

        // Fallback: if doctor unavailable, handle /unpark here; ignore /status (local handler exists)
        if (cmd === '/unpark' || cmd.startsWith('/unpark@')) {
          const res = await unparkMintLocal(args?.[0]);
          await globalThis.sendTelegramMessage?.(res, { maxLen: 500 }).catch(()=>{});
        }

        // Always leave a breadcrumb for other modules
        globalThis.__lastTelegramCommand = { command, args, from, ts: Date.now() };
      } catch (e) {
        try { console.warn('[telegramBot] command handler error:', e?.message || e); } catch {}
      }
    });
  } catch (e) {
    try { console.warn('[telegramBot] doctor load error:', e?.message || e); } catch {}
  }
})();

/* ───────────────────────── DNS / Networking tweaks ───────────────────────── */
try { dns.setDefaultResultOrder?.('ipv4first'); } catch {}

/* ───────────────────────── Telegram 429 controls ──────────────────────────── */
const SUPPRESS_TG_429 = String(process.env.TELEGRAM_SUPPRESS_429 ?? 'true') === 'true';
const TG_POLL_INTERVAL_MS = Number(process.env.TELEGRAM_POLL_INTERVAL_MS ?? 1500);
const TG_SEND_GAP_MS = Number(process.env.TG_SEND_GAP_MS ?? 1500);
const TG_REQ_TIMEOUT_MS = Number(process.env.TELEGRAM_REQ_TIMEOUT_MS ?? 10000);

const BACKOFF_START_MS = Math.max(500, Number(process.env.TELEGRAM_BACKOFF_START_MS ?? 2000));
const BACKOFF_MAX_MS   = Math.max(BACKOFF_START_MS, Number(process.env.TELEGRAM_BACKOFF_MAX_MS ?? 60_000));

const RAW_PROXY =
  process.env.HTTPS_PROXY ||
  process.env.HTTP_PROXY ||
  '';
function isPlaceholderProxy(u = '') {
  const s = String(u).trim().toLowerCase();
  if (!s) return false;
  return /user:pass@proxy:port/.test(s);
}
const EFFECTIVE_PROXY = isPlaceholderProxy(RAW_PROXY) ? '' : RAW_PROXY;

const truthy = v => ['1','true','yes','on'].includes(String(v).toLowerCase());
const TELEGRAM_DISABLE = truthy(process.env.TELEGRAM_DISABLE);
const TELEGRAM_SEND_ONLY = truthy(process.env.TELEGRAM_SEND_ONLY);

const TG_BASE_SILENT = String(
  process.env.TG_BASE_SILENT ?? process.env.TELEGRAM_BASE_SILENT ?? 'false'
) === 'true';

const TG_DISABLE_POLLING = TELEGRAM_DISABLE || TELEGRAM_SEND_ONLY;
// honor your preference: if bot is disabled, do not send at all
const TG_DISABLE_SEND    = TELEGRAM_DISABLE === true;

const token = process.env.TELEGRAM_BOT_TOKEN;
const defaultChatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
const ALLOW_CHATS = new Set(
  String(process.env.TELEGRAM_ALLOWED_CHATS || defaultChatId)
    .split(/[,\s]+/)
    .map(s => s.trim())
    .filter(Boolean)
);

/* ---------------- Spam / dedupe controls (broadcast only) ---------------- */
const TG_SPAM_SUPPRESS = String(process.env.TG_SPAM_SUPPRESS ?? 'true') === 'true';
const TG_SUPPRESS_REGEX_SRC =
  process.env.TG_SUPPRESS_REGEX ??
  '(?:^|\\b)(?:not tradable|no_route_est|no routes? found|backing off|backoff active|checking mint|retry|http 429|too many requests)\\b';
const TG_SUPPRESS_REGEX = new RegExp(TG_SUPPRESS_REGEX_SRC, 'i');
const TG_DEDUP_WINDOW_MS = Number(process.env.TG_DEDUP_WINDOW_MS ?? 120000);
const TG_MAX_PER_MINUTE  = Number(process.env.TG_MAX_PER_MINUTE ?? 20);
const TG_SUCCESS_DEDUP_MS = Number(process.env.TG_SUCCESS_DEDUP_MS ?? 7000);

globalThis._tgSpamSuppressionEnabled ??= TG_SPAM_SUPPRESS;
const _tgRecentKeys = new Map();
let _tgWindowStart = Date.now();
let _tgWindowCount = 0;

/* ------------------------- helpers ------------------------- */
function escapeHtml(s = '') { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function bold(s) { return `<b>${escapeHtml(s)}</b>`; }
function code(s) { return `<code>${escapeHtml(s)}</code>`; }
function chunk(s, n = 3500) { const out=[]; for (let i=0;i<s.length;i+=n) out.push(s.slice(i,i+n)); return out; }

function parsePctInput(s) { const n = parseFloat(String(s||'').replace('%','')); return Number.isNaN(n)?null:n/100; }
function parseBool(s) { const v=String(s||'').toLowerCase(); if(['on','true','yes','1'].includes(v))return true; if(['off','false','no','0'].includes(v))return false; return null; }
function parseDuration(s){ const m=String(s||'').trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i); if(!m)return null; const val=parseFloat(m[1]); const u=(m[2]||'ms').toLowerCase(); const mult=u==='ms'?1:u==='s'?1000:u==='m'?60000:3600000; return Math.round(val*mult); }
function parseNumber(s){ const n=Number(s); return Number.isFinite(n)?n:null; }
function cleanBase58(s){ return String(s??'').normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g,'').trim(); }
function sanitizeForMint(text){ if(text==null)return''; return String(text).normalize('NFKC').replace(/[\u200B-\u200D\uFEFF\u200E\u200F\u202A-\u202E\u2066-\u2069]/g,'').replace(/\s+/g,' ').trim(); }
function extractMint(text){ const m=sanitizeForMint(text).match(/[1-9A-HJ-NP-Za-km-z]{32,44}/); return m?m[0]:null; }
function parseSellPctArg(argLike){
  if(argLike==null||argLike==='')return 1.0;
  const raw=String(argLike).trim().replace(',','.');
  const n=parseFloat(raw.replace(/[% ]/g,'')); 
  if(!Number.isFinite(n)||n<=0)return 1.0;
  return /%$/.test(raw)||n>1 ? Math.min(1,n/100) : Math.min(1,n);
}

/* ---------------- pacing for sends (NOT applied to command replies) ---------------- */
let _lastSendTs = 0;
async function sendGate() {
  if (TG_DISABLE_SEND) return false;
  const now = Date.now();
  const wait = Math.max(0, _lastSendTs + TG_SEND_GAP_MS - now);
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  _lastSendTs = Date.now();
  return true;
}

// Generic HTML sender; can be forced to bypass gate (for command replies)
async function sendHTML(botLike, chatId, text, opts = {}) {
  if (!botLike) return;
  const force = opts.__force === true;
  const options = { disable_web_page_preview: true, ...opts };
  delete options.__force;
  options.parse_mode = options.parse_mode || 'HTML';

  if (!force && !(await sendGate())) return;
  for (const part of chunk(String(text))) {
    try { await botLike.sendMessage(chatId, part, options); }
    catch (e) { if (process.env.DEBUG_TG_SEND_ERRORS === 'true') console.warn('[Telegram] sendHTML error:', e?.message || e); }
  }
}

/* ─────────────── unified global Telegram sender (DIRECT HTTP only) ─────────────── */
globalThis.sendTelegramMessage = async (msg, options = {}) => {
  try {
    if (TG_DISABLE_SEND) return;
    const text = String(msg || '');
    const lower = text.toLowerCase();

    const TG_ONLY_BUYSELL = String(process.env.TELEGRAM_ONLY_BUYSELL ?? 'true') === 'true';
    const TG_DROP_MINTS = String(process.env.TG_DROP_MINTS ?? 'true') === 'true';
    const TG_ESSENTIAL_RE =
      /\b(?:buy\s+(?:confirmed|filled|executed)|test\s*buy\s*confirmed|sell\s+(?:confirmed|filled|executed)|auto-?sell\s+(?:confirmed|executed)|sold)\b/i;

    if (TG_DROP_MINTS && /\bnew\s+mint\s+detected\b/i.test(lower)) return;

    if (TG_ONLY_BUYSELL) {
      if (!TG_ESSENTIAL_RE.test(lower)) return;
    }

    const baseSilent =
      lower.includes('detected new token mint') ||
      lower.includes('buying token') ||
      lower.includes('no lp') ||
      lower.includes('retry') ||
      lower.includes('quote error') ||
      lower.includes('route or swap issue') ||
      lower.includes('safety score') ||
      lower.includes('handlemint') ||
      lower.includes('gave up') ||
      lower.includes('skipped') ||
      lower.includes('failed to buy');
    const TG_BASE_SILENT = String(
      process.env.TG_BASE_SILENT ?? process.env.TELEGRAM_BASE_SILENT ?? 'false'
    ) === 'true';
    if (baseSilent && TG_BASE_SILENT) {
      return;
    }

    if (globalThis._tgSpamSuppressionEnabled) {
      const mint = extractMint(text) || '';
      const key = TG_ESSENTIAL_RE.test(lower)
        ? `ok:${mint || 'generic'}`
        : (TG_SUPPRESS_REGEX.test(lower) ? `s:${mint || 'generic'}` : '');
      if (key) {
        const now = Date.now();
        const last = _tgRecentKeys.get(key) || 0;
        const windowMs = key.startsWith('ok:') ? TG_SUCCESS_DEDUP_MS : TG_DEDUP_WINDOW_MS;
        if (now - last < windowMs) return;
        _tgRecentKeys.set(key, now);
        if (now - _tgWindowStart > 60_000) {
          _tgWindowStart = now;
          _tgWindowCount = 0;
        }
        _tgWindowCount += 1;
        if (_tgWindowCount > TG_MAX_PER_MINUTE) return;
      }
    }

    const target = defaultChatId || globalThis.lastTelegramChatId;
    if (!target) {
      if (process.env.DEBUG_TG_SEND_ERRORS === 'true') {
        console.warn('[Telegram] No chat target: set TELEGRAM_CHAT_ID or send a DM to the bot to seed lastTelegramChatId.');
      }
      return;
    }
    if (ALLOW_CHATS.size && !ALLOW_CHATS.has(String(target))) return;

    const hasMode = !!options.parse_mode;
    const payload = hasMode ? String(msg) : escapeHtml(String(msg));
    const finalMode = hasMode ? options.parse_mode : 'HTML';

    if (!(await sendGate())) return;
    try {
      const body = {
        chat_id: target,
        text: String(payload),
        parse_mode: finalMode,
        disable_web_page_preview: true,
        ...('reply_markup' in options ? { reply_markup: options.reply_markup } : {}),
      };
      await jFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        // use timeoutMs (not timeout) to match jFetch signature
        timeoutMs: 8000,
        retries: 0,
        domain: 'OTHER',
        tag: 'TELEGRAM',
      });
    } catch (e) {
      if (process.env.DEBUG_TG_SEND_ERRORS === 'true') console.warn('[Telegram] direct send failed:', e?.message || e);
    }
  } catch {}
};

if (!token) console.error('[Telegram] ❌ Missing TELEGRAM_BOT_TOKEN');

function _pidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
function acquireTelegramLock(lockPath = TG_LOCK) {
  const myPid = String(process.pid);
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, myPid);
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (e?.code !== 'EEXIST') return false;
    try {
      const raw = (fs.readFileSync(lockPath, 'utf8') || '').trim();
      const oldPid = Number(raw);
      const st = fs.statSync(lockPath);
      const tooOld = Date.now() - (st.mtimeMs || st.ctimeMs || 0) > TG_LOCK_MAX_AGE_MS;
      if (!Number.isFinite(oldPid) || !_pidAlive(oldPid) || tooOld) {
        try { fs.rmSync(lockPath, { force: true }); } catch {}
        const fd = fs.openSync(lockPath, 'wx');
        fs.writeFileSync(fd, myPid);
        fs.closeSync(fd);
        console.log('[Telegram] 🔐 Reclaimed stale poll lock.');
        return true;
      }
      return false;
    } catch {
      try { fs.rmSync(lockPath, { force: true }); } catch {}
      try {
        const fd = fs.openSync(lockPath, 'wx');
        fs.writeFileSync(fd, myPid);
        fs.closeSync(fd);
        console.log('[Telegram] 🔐 Reclaimed unreadable poll lock.');
        return true;
      } catch { return false; }
    }
  }
}
function cleanupLock() {
  try {
    const raw = (fs.readFileSync(TG_LOCK, 'utf8') || '').trim();
    if (raw === String(process.pid)) fs.rmSync(TG_LOCK, { force: true });
  } catch {}
}

const WANT_POLL = !!token && !TELEGRAM_DISABLE && !TELEGRAM_SEND_ONLY;
globalThis.__tgPollLockTaken ??= null;
const HAVE_LOCK = WANT_POLL
  ? (globalThis.__tgPollLockTaken ??= acquireTelegramLock())
  : false;

if (HAVE_LOCK) {
  process.on('exit', cleanupLock);
  ['SIGINT','SIGTERM','SIGHUP','SIGQUIT','uncaughtException','unhandledRejection']
    .forEach(ev => process.on(ev, () => { cleanupLock(); try { process.exit(0); } catch {} }));
}

/* ------------------------- progress.json helpers ------------------------- */
const PROGRESS_FILE = path.join(DATA_DIR, 'progress.json');

function loadProgressSafe() {
  try {
    const raw = fs.readFileSync(PROGRESS_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
function saveProgressSafe(obj) {
  try {
    fs.mkdirSync(path.dirname(PROGRESS_FILE), { recursive: true });
    obj.updated_at = new Date().toISOString();
    fs.writeFileSync(PROGRESS_FILE, JSON.stringify(obj, null, 2));
    return true;
  } catch { return false; }
}
function progressStats(prog) {
  let todo=0,inprog=0,done=0,total=0;
  for (const ph of (prog?.phases || [])) {
    for (const t of (ph.tasks || [])) {
      total++;
      if (t.status === 'done') done++;
      else if (t.status === 'in_progress') inprog++;
      else todo++;
    }
  }
  const pct = (n) => total ? (100*n/total).toFixed(1) : '0.0';
  return { total, done, inprog, todo, pctDone: pct(done), pctInprog: pct(inprog), pctTodo: pct(todo) };
}
function findTask(prog, taskId) {
  for (const ph of (prog?.phases || [])) {
    for (const t of (ph.tasks || [])) {
      if (t.id === taskId) return { phase: ph, task: t };
    }
  }
  return null;
}
function formatPhaseList(ph) {
  const rows = (ph.tasks || []).map(t => {
    const icon = t.status === 'done' ? '✅' : (t.status === 'in_progress' ? '🔄' : '⏳');
    const note = t.notes ? ` — ${escapeHtml(String(t.notes))}` : '';
    return `  ${icon} <b>${escapeHtml(t.id)}</b>  ${escapeHtml(t.title)}${note}`;
  }).join('\n');
  return `<b>${escapeHtml(ph.id)} — ${escapeHtml(ph.name)}</b>\n${rows || '  (no tasks)'}`;
}

/* ------------------------- singleton init (poller only if HAVE_LOCK) ------------------------- */
if (!globalThis.botInstance && !!token && !TELEGRAM_DISABLE && !TELEGRAM_SEND_ONLY && HAVE_LOCK) {
  console.log('[Telegram] ✅ Telegram bot initialized (poller)');
  console.log('[Telegram] ℹ️ Progress commands registered from ../commands/registerProgress.mjs');
  let connection;
  try {
    const { getPrimaryConnection } = await import('./rpcRouter.mjs');
    connection = getPrimaryConnection('confirmed');
  } catch {
    connection = new Connection(process.env.RPC_URL || clusterApiUrl('mainnet-beta'), 'confirmed');
  }

  const keypair = getKeypair();

  const requestCfg = {
    gzip: true,
    forever: true,
    timeout: TG_REQ_TIMEOUT_MS,
    proxy: EFFECTIVE_PROXY || undefined,
    strictSSL: true,
  };

  const bot = new TelegramBot(token, {
    polling: {
      interval: TG_POLL_INTERVAL_MS,
      params: { timeout: 50, allowed_updates: ['message', 'callback_query'] },
      autoStart: true,
    },
    filepath: false,
    request: requestCfg,
  });
  globalThis.botInstance = bot;

  let backoffMs = BACKOFF_START_MS;
  let restarting = false;

  try {
    const me = await bot.getMe();
    const uname = me?.username ? `@${me.username}` : '(unknown)';
    console.log(`[Telegram] 🤖 Bot ready as ${uname} on ${os.hostname()}`);
    // Successful start — reset backoff for future restarts
    backoffMs = BACKOFF_START_MS;
  } catch (e) {
    console.warn('[Telegram] ⚠ getMe failed:', e?.message || e);
  }

  function isTransientError(e) {
    const s = `${e?.code || ''} ${e?.cause?.code || ''} ${e?.message || ''}`.toUpperCase();
    return /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ESOCKETTIMEDOUT|ECONNREFUSED/.test(s)
        || /SOCKET HANG UP|TIMEOUT/.test(s);
  }

  async function restartPollingWithBackoff(reason = '') {
    if (restarting) return;
    restarting = true;
    try {
      console.warn(`[Telegram] 🔁 restarting polling${reason ? ` (${reason})` : ''} in ${backoffMs}ms`);
      await bot.stopPolling().catch(() => {});
      await new Promise(r => setTimeout(r, backoffMs));
      await bot.startPolling();
      backoffMs = Math.min(backoffMs * 2, BACKOFF_MAX_MS);
    } catch (e) {
      console.error('[Telegram] ❌ restart failed:', e?.message || e);
    } finally {
      restarting = false;
    }
  }

  const dumpPollingError = (err) => {
    const bits = [];
    if (err?.name) bits.push(err.name);
    if (err?.code) bits.push(`code=${err.code}`);
    if (err?.cause?.code) bits.push(`cause=${err.cause.code}`);
    if (err?.response?.statusCode) bits.push(`http=${err.response.statusCode}`);
    const head = bits.length ? ` (${bits.join(' ')})` : '';
    const body = err?.response?.body ? ` body=${String(err.response.body).slice(0, 200)}` : '';
    const msg = err?.message || String(err);
    console.error(`[Telegram] Polling error${head}: ${msg}${body}`);
    const errs = err?.error?.errors || err?.errors;
    if (Array.isArray(errs)) errs.forEach((e, i) => console.error(`[Telegram]  └─ [${i}] ${e?.code || ''} ${e?.message || e}`));
  };

  const reply = (msg, text, opts = {}) => {
    const payload = String(opts.parse_mode || '').toUpperCase() === 'HTML' ? String(text) : escapeHtml(String(text));
    if (process.env.DEBUG_TG_CMDS === '1') console.log('[Telegram] ↩ reply to', msg.chat?.id, 'cmd=', (msg.text||'').slice(0,64));
    return sendHTML(bot, msg.chat.id, payload, { ...opts, parse_mode: 'HTML', __force: true });
  };

  const BOTTAG = '(?:@[A-Za-z0-9_]+)?';
  const on = (re, fn) => bot.onText(re, (msg, ...rest) => { if (process.env.DEBUG_TG_CMDS === '1') console.log('[Telegram] ⌨ cmd:', msg.text); fn(msg, ...rest); });
  const endOrSpace = '(?:\\s|$)';

  /* ---------------- core sell handler --------------- */
  async function handleManualSellRequest(msg, mintText, pctArg) {
    const parsed = (() => {
      const maybe = extractMint(mintText);
      if (!maybe) return { ok:false, reason:'NO_MINT', detail:'No base58-looking mint found in input.' };
      const cleaned = cleanBase58(maybe);
      try { const pk = new PublicKey(cleaned); return { ok:true, mint: pk.toBase58() }; }
      catch (e){ const hex=[...cleaned].map(c=>c.charCodeAt(0).toString(16).padStart(2,'0')).join(' '); return { ok:false, reason:'BAD_BASE58', detail:`Invalid public key input. hex=${hex}` }; }
    })();
    if (!parsed.ok) {
      if (parsed.reason === 'NO_MINT') {
        return reply(
          msg,
          '⚠️ Please provide a valid mint address or Solscan token URL.\n' +
          'Examples:\n' +
          code('/sell Ds7YRk6f3Y5aNWtdYzd4Ng7F7tKwT36UQgUx9Ed4xAak 25%') + '\n' +
          code('/sell https://solscan.io/token/Ds7YRk6f3Y5aNWtdYzd4Ng7F7tKwT36UQgUx9Ed4xAak'),
          { parse_mode: 'HTML' }
        );
      }
      return reply(msg, `⛔ ${parsed.detail}`, { parse_mode: 'HTML' });
    }
    const mint = parsed.mint;
    const pct = parseSellPctArg(pctArg);
    if (!(pct > 0 && pct <= 1) || (pctArg && isNaN(parseFloat(String(pctArg).replace('%',''))))) {
      return reply(msg, '⚠️ Usage: ' + code('/sell <mint|url> [pct]') + ' (0–1 or like 25%)', { parse_mode: 'HTML' });
    }

    if (typeof globalThis.enqueueSell === 'function') {
      globalThis.enqueueSell(mint, pct, 'manual');
      return reply(msg, `🧾 Queued sell of ${Math.round(pct*100)}% for ${code(mint)} — will execute shortly.`, { parse_mode: 'HTML' });
    }

    await reply(msg, '⚠️ Durable sell queue not active; attempting direct sell now…', { parse_mode: 'HTML' });
    try {
      const { autoSellToken } = await import('./autoSellREST.mjs');
      // pass options as expected, and suppress broadcast (notify:false)
      const sellOpts = (pct >= 0.9999) ? { sellAll: true } : { sellPct: Math.round(pct * 100) };
      const res = await autoSellToken(mint, { ...sellOpts, notify: false });

      if (res?.txid) {
        try { await recordSellPosition({ mint, fraction: pct, sig: res.txid }); } catch {}
        return reply(
          msg,
          `✅ Sold${res?.via ? ` via ${escapeHtml(res.via)}` : ''}\nMint: ${code(mint)}\nTX: https://solscan.io/tx/${res.txid}`,
          { parse_mode: 'HTML' }
        );
      }
      const reason = String(res?.error || res?.reason || 'Unknown error');
      const hint = /invalid public key input/i.test(reason)
        ? '\n\nHint: If this persists, ensure the mint you sent is correct and your environment variable TOKEN_2022 (if set) is a valid base58; otherwise leave it unset.'
        : '';
      return reply(msg, `❌ Sell error: ${escapeHtml(reason)}${escapeHtml(hint)}`, { parse_mode: 'HTML' });
    } catch (e) {
      return reply(msg, `❌ Sell error: ${escapeHtml(e?.message || String(e))}`, { parse_mode: 'HTML' });
    }
  }

  /* ------------------------- COMMANDS ------------------------- */

  on(new RegExp(`^/start${BOTTAG}${endOrSpace}`, 'i'), (msg) => reply(msg, '🤖 Sniper bot is active and listening!'));

  // Only register local /status if doctor is NOT available (to avoid double replies)
  if (!globalThis.__doctorAvailable) {
    on(new RegExp(`^/status${BOTTAG}${endOrSpace}`, 'i'), async (msg) => {
      const status = await isBotPaused() ? `⏸️ Bot is ${bold('paused')}` : `▶️ Bot is ${bold('running')}`;
      reply(msg, status, { parse_mode: 'HTML' });
    });
  }

  on(new RegExp(`^/pause${BOTTAG}${endOrSpace}`, 'i'), (msg) => { pauseBot(); reply(msg, '⏸️ Bot paused'); });
  on(new RegExp(`^/resume${BOTTAG}${endOrSpace}`, 'i'), (msg) => { resumeBot(); reply(msg, '▶️ Bot resumed'); });

  on(new RegExp(`^/logs${BOTTAG}${endOrSpace}`, 'i'), (msg) => {
    try {
      const logFile = process.env.TG_LOG_FILE || path.resolve(process.cwd(), 'logs/sniper.log');
      const logs = fs.readFileSync(logFile, 'utf-8')
        .split('\n')
        .slice(-15)
        .join('\n');
      reply(msg, `📜 Last 15 logs:\n${escapeHtml(logs)}`, { parse_mode: 'HTML' });
    } catch { reply(msg, '⚠️ No logs available.'); }
  });

  // ✅ Holdings: positions store first, then legacy fallbacks
  on(new RegExp(`^/holdings${BOTTAG}${endOrSpace}`, 'i'), async (msg) => {
    try {
      const opens = await listOpenPositions().catch(() => []);
      if (Array.isArray(opens) && opens.length) {
        const formatted = opens.map(p => {
          const avg = Number(p.avgPriceSol || 0);
          const qty = Number(p.qty || 0);
          return `• ${p.mint}\n  qty: ${qty.toLocaleString()}  avg≈${avg ? avg.toFixed(9) : 'n/a'} SOL  since: ${p.firstAt || '—'}`;
        }).join('\n\n');
        return reply(msg, `💼 ${bold('Current Holdings (ledger):')}\n\n${formatted}`, { parse_mode: 'HTML' });
      }

      const { getLiveHoldingsWithPnL } = await import('./pnlTracker.mjs');
      const list = await getLiveHoldingsWithPnL().catch(() => null);

      const rows = Array.isArray(list) && list.length ? list : await (async () => {
        const raw = await getHoldings().catch(() => []);
        return raw.map(h => ({
          mint: h.mint, symbol: h.symbol || h.mint,
          buyPrice: Number(h.buyAmount || 0),
          estimatedSell: Number(h.estSolValue || 0),
          buyTimestamp: h.buyTimestamp || null,
        }));
      })();

      if (!rows.length) return reply(msg, '💼 Current Holdings:\n⚠️ No holdings found.', { parse_mode: 'HTML' });

      const formatted = rows.map(h => {
        const name = escapeHtml(h.symbol || h.mint);
        const buy  = Number(h.buyPrice || h.buyAmount || 0);
        const cur  = Number(h.estimatedSell ?? h.estimatedSellValue ?? h.estSolValue ?? 0);
        const pnl  = cur - buy;
        const pct  = buy > 0 ? ((pnl / buy) * 100).toFixed(2) : '0.00';
        const held = h.timeHeld || (h.buyTimestamp ? `${Math.floor((Date.now()-h.buyTimestamp)/60000)}m` : '–');
        return `• ${name}\n  Buy: ${buy.toFixed(4)} | Now: ${cur.toFixed(4)} | PnL: ${pnl.toFixed(4)} (${pct}%) | Held: ${held}`;
      }).join('\n\n');

      reply(msg, `💼 ${bold('Current Holdings:')}\n\n${formatted}`, { parse_mode: 'HTML' });
    } catch (err) { console.error('[Telegram] /holdings error:', err?.message || err); reply(msg, '❌ Failed to load holdings.'); }
  });

  on(new RegExp(`^/pnl${BOTTAG}${endOrSpace}`, 'i'), async (msg) => {
    try {
      let realized = null, buys = null, sells = null;
      try {
        const { getPnLSummary } = await import('./pnlTracker.mjs');
        if (typeof getPnLSummary === 'function') {
          const s = await getPnLSummary();
          realized = Number(s?.realizedNet ?? s?.totalProfit ?? 0);
          buys = Number(s?.buys ?? s?.totalBuys ?? 0);
          sells = Number(s?.sells ?? s?.totalSells ?? 0);
        }
      } catch {}
      if (realized == null) {
        const trades = await getTrades();
        realized = trades.reduce((acc, t) => acc + (t.sellAmount || 0) - (t.buyAmount || 0), 0);
        buys = trades.filter(t => t.type === 'buy').length;
        sells = trades.filter(t => t.type === 'sell').length;
      }
      reply(msg, `💰 ${bold('Realized PnL')}: ${escapeHtml(realized.toFixed(4))} SOL${(buys!=null&&sells!=null)?` (${buys} buys, ${sells} sells)`:''}`, { parse_mode: 'HTML' });
    } catch (e) { reply(msg, `❌ Failed to compute PnL: ${escapeHtml(e?.message || String(e))}`); }
  });

  on(new RegExp(`^/balance${BOTTAG}${endOrSpace}|^/sol${BOTTAG}${endOrSpace}`, 'i'), async (msg) => {
    try {
      const lamports = await getWalletBalance('confirmed');
      reply(msg, `💰 Wallet Balance: ${(lamports / 1e9).toFixed(4)} SOL`);
    } catch (e) {
      console.error('[Telegram] ❌ Balance error via hedged wallet:', e?.message || e);
      try {
        const lamports = await connection.getBalance(keypair.publicKey, 'confirmed');
        reply(msg, `💰 Wallet Balance (direct): ${(lamports / 1e9).toFixed(4)} SOL`);
      } catch (inner) {
        console.error('[Telegram] ❌ Balance fallback error:', inner?.message || inner);
        reply(msg, '❌ Failed to fetch wallet balance via RPC pool or fallback.');
      }
    }
  });

  on(new RegExp(`^/sell${BOTTAG}\\s+([\\s\\S]+)$`, 'i'), async (msg, match) => {
    const tail = sanitizeForMint(match?.[1] || '');
    const parts = tail.split(/\s+/);
    const pctIdx = parts.findIndex(p => /^(\d+(?:\.\d+)?)(%?)$/.test(p));
    const pctArg = pctIdx >= 0 ? parts.splice(pctIdx, 1)[0] : undefined;
    const mintSide = parts.join(' ');
    await handleManualSellRequest(msg, mintSide, pctArg);
  });

  on(new RegExp(`^/sellraw${BOTTAG}\\s+([^\\s]+)(?:\\s+([^\\s]+))?${endOrSpace}`, 'i'), async (msg, m) => {
    await handleManualSellRequest(msg, m?.[1] || '', m?.[2]);
  });

  on(new RegExp(`^/buytest${BOTTAG}\\s+([\\s\\S]+)$`, 'i'), async (msg, match) => {
    try {
      const tail = sanitizeForMint(match?.[1] || '');
      const parts = tail.split(/\s+/);
      const solIdx = parts.findIndex(p => /^(\d+(?:[.,]\d+)?)$/.test(p));
      const solArg = solIdx >= 0 ? Number(parts.splice(solIdx, 1)[0].replace(',','.')) : 0.02;
      const mintText = parts.join(' ');
      const maybe = extractMint(mintText);
      if (!maybe) return reply(msg, '⚠️ No base58-looking mint found in input.', { parse_mode: 'HTML' });
      const parsedMint = new PublicKey(cleanBase58(maybe)).toBase58();
      const { forceBuy } = await import('./autoBuyREST.mjs');
      await reply(msg, `🧪 Sending test buy ~${solArg} SOL for ${code(parsedMint)}…`, { parse_mode: 'HTML' });
      const res = await forceBuy(parsedMint, solArg);
      if (res?.txid) return reply(msg, `✅ Test buy confirmed via ${escapeHtml(res?.via || 'Jupiter')} for ${solArg.toFixed(4)} SOL
<b>Mint</b>: ${code(parsedMint)}
TX: <a href="https://solscan.io/tx/${res.txid}">solscan</a>`, { parse_mode: 'HTML' });
      return reply(msg, `❌ Test buy failed: ${escapeHtml(res?.reason || 'Unknown')}`, { parse_mode: 'HTML' });
    } catch (e) { reply(msg, `❌ Test buy error: ${escapeHtml(e?.message || String(e))}`, { parse_mode: 'HTML' }); }
  });

  /* ------------------------- /progress commands ------------------------- */
  function progressStatsBrief(prog) {
    const st = progressStats(prog);
    return (
      `📈 <b>Progress (brief)</b>\n` +
      `Total: ${st.total} | ✅ ${st.done} (${st.pctDone}%) | ` +
      `🔄 ${st.inprog} (${st.pctInprog}%) | ⏳ ${st.todo} (${st.pctTodo}%)`
    );
  }
  function progressFull(prog) {
    const st = progressStats(prog);
    const p1 = (prog.phases || []).find(p => p.id === 'P1') || (prog.phases || [])[0];
    const p1txt = p1 ? formatPhaseList(p1) : '(no phases)';
    return (
      `📈 <b>Progress</b>\n` +
      `Total: ${st.total} | ✅ ${st.pctDone}% done | ` +
      `🔄 ${st.pctInprog}% in_progress | ⏳ ${st.pctTodo}% todo\n\n` +
      `${p1txt}`
    );
  }

  on(new RegExp(`^/progress_brief${BOTTAG}(?:\\s+([\\s\\S]*))?$`, 'i'), async (msg) => {
    const prog = loadProgressSafe();
    if (!prog) return reply(msg, '⚠️ progress.json not found or invalid. Put it at ' + code(PROGRESS_FILE));
    return reply(msg, progressStatsBrief(prog), { parse_mode: 'HTML' });
  });

  on(new RegExp(`^/progress${BOTTAG}(?:\\s+([\\s\\S]*))?$`, 'i'), async (msg, m) => {
    const argline = String(m?.[1] || '').trim();
    const prog = loadProgressSafe();
    if (!prog) {
      return reply(msg, '⚠️ progress.json not found or invalid. Put it at ' + code(PROGRESS_FILE), { parse_mode: 'HTML' });
    }

    const parts = argline ? argline.split(/\s+/) : [];
    const sub = (parts.shift() || '').toLowerCase();

    if (sub === 'brief') {
      return reply(msg, progressStatsBrief(prog), { parse_mode: 'HTML' });
    }

    if (!sub) {
      return reply(msg, progressFull(prog), { parse_mode: 'HTML' });
    }

    if (sub === 'stats') {
      const st = progressStats(prog);
      return reply(
        msg,
        `📊 <b>Progress Stats</b>\n` +
        `Total tasks: ${st.total}\n` +
        `✅ done: ${st.done} (${st.pctDone}%)\n` +
        `🔄 in_progress: ${st.inprog} (${st.pctInprog}%)\n` +
        `⏳ todo: ${st.todo} (${st.pctTodo}%)\n` +
        `Updated: ${escapeHtml(prog.updated_at || 'n/a')}`,
        { parse_mode: 'HTML' }
      );
    }

    if (sub === 'list') {
      const phId = parts[0];
      if (!phId) {
        const blocks = (prog.phases || []).map(formatPhaseList).join('\n\n');
        return reply(msg, `🗂️ <b>All Phases</b>\n\n${blocks}`, { parse_mode: 'HTML' });
      }
      const ph = (prog.phases || []).find(p => p.id.toLowerCase() === phId.toLowerCase());
      if (!ph) return reply(msg, `❌ No phase ${code(phId)} found.`, { parse_mode: 'HTML' });
      return reply(msg, `🗂️ ${formatPhaseList(ph)}`, { parse_mode: 'HTML' });
    }

    if (sub === 'set') {
      const taskId = parts.shift();
      const status  = parts.shift();
      if (!taskId || !status) {
        return reply(msg, 'Usage: ' + code('/progress set <TASK_ID> <todo|in_progress|done> [NOTE…]'), { parse_mode: 'HTML' });
      }
      const hit = findTask(prog, taskId);
      if (!hit) return reply(msg, `❌ Task ${code(taskId)} not found.`, { parse_mode: 'HTML' });
      const valid = new Set(prog.status_enum || ['todo','in_progress','done']);
      if (!valid.has(status)) return reply(msg, `❌ Invalid status ${code(status)}.`, { parse_mode: 'HTML' });
      hit.task.status = status;
      if (parts.length) hit.task.notes = parts.join(' ');
      if (!saveProgressSafe(prog)) return reply(msg, '❌ Failed to save progress.json', { parse_mode: 'HTML' });
      return reply(msg, `✔ Updated ${code(taskId)} → <b>${escapeHtml(status)}</b>${hit.task.notes ? `\n📝 ${escapeHtml(hit.task.notes)}` : ''}`, { parse_mode: 'HTML' });
    }

    if (sub === 'note') {
      const taskId = parts.shift();
      if (!taskId || !parts.length) {
        return reply(msg, 'Usage: ' + code('/progress note <TASK_ID> <NOTE…>'), { parse_mode: 'HTML' });
      }
      const hit = findTask(prog, taskId);
      if (!hit) return reply(msg, `❌ Task ${code(taskId)} not found.`, { parse_mode: 'HTML' });
      hit.task.notes = parts.join(' ');
      if (!saveProgressSafe(prog)) return reply(msg, '❌ Failed to save progress.json', { parse_mode: 'HTML' });
      return reply(msg, `📝 Noted ${code(taskId)}: ${escapeHtml(hit.task.notes)}`, { parse_mode: 'HTML' });
    }

    return reply(
      msg,
      'Usage:\n' +
        code('/progress') + ' — summary\n' +
        code('/progress brief') + ' — one-line stats\n' +
        code('/progress stats') + '\n' +
        code('/progress list [PHASE_ID]') + '\n' +
        code('/progress set <TASK_ID> <todo|in_progress|done> [NOTE…]') + '\n' +
        code('/progress note <TASK_ID> <NOTE…>'),
      { parse_mode: 'HTML' }
    );
  });

  on(new RegExp(`^/(?:help|commands)${BOTTAG}${endOrSpace}`, 'i'), (msg) => {
    const lines = [
      '🤖 <b>Commands</b>',
      code('/status') + ' — system status',
      code('/pause') + ' | ' + code('/resume'),
      code('/holdings') + ' — open positions',
      code('/pnl') + ' — realized PnL',
      code('/balance') + ' (or ' + code('/sol') + ') — wallet SOL',
      code('/sell <mint|url> [pct]') + ' — e.g. 25 or 25%',
      code('/sellraw <mint> [pct]'),
      code('/buytest <mint|url> [sol]'),
      code('/progress') + ' — detailed summary',
      code('/progress brief') + ' — one-line stats',
      code('/progress list [PHASE_ID]'),
      code('/progress set <TASK_ID> <todo|in_progress|done> [NOTE…]'),
      code('/progress note <TASK_ID> <NOTE…>'),
    ];
    if (isAdmin({ id: globalThis.lastTelegramChatId })) {
      lines.push(code('/unpark <mint>') + ' — admin only');
    }
    reply(msg, lines.join('\n'), { parse_mode: 'HTML' });
  });

  bot.on('message', (msg) => {
    // Any inbound activity means we’re healthy — reset restart backoff
    backoffMs = BACKOFF_START_MS;
    const cid = String(msg.chat?.id || '');
    if (!cid) return;
    if (!ALLOW_CHATS.size || ALLOW_CHATS.has(cid)) {
      globalThis.lastTelegramChatId = cid;
    }

    // Parse text message and emit command via telegramEmitter (single route)
    try {
      const text = (msg.text || '').trim();
      if (text && text.startsWith('/')) {
        const parts = text.split(/\s+/);
        const command = parts[0].toLowerCase();
        const args = parts.slice(1);
        const from = { id: msg.from?.id, username: msg.from?.username };
        telegramEmitter.emit('command', { command, args, from, raw: msg });
      }
    } catch {}
  });

  bot.on('polling_error', (err) => {
    const msg  = err?.message || '';
    const code = err?.response?.statusCode || err?.response?.status || err?.code;

    if ((code === 429 || /429/.test(String(msg))) && SUPPRESS_TG_429) {
      const now = Date.now();
      if (!bot.__tg429Last || now - bot.__tg429Last > 10_000) {
        bot.__tg429Last = now;
        console.warn('[Telegram] 429 polling — backing off…');
      }
      return;
    }
    if (code === 409 || /409/.test(String(msg))) { console.log('[Telegram] ⚠️ Polling conflict suppressed (409)'); return; }

    dumpPollingError(err);

    const up = String(msg).toUpperCase();
    if (isTransientError(err) || /EFATAL|AGGREGATEERROR/.test(up)) {
      restartPollingWithBackoff(/EFATAL/.test(up) ? 'EFATAL' : 'transient');
    }
  });

  console.log('[Telegram] ✅ Bot is listening for commands...');
} else if (!globalThis.botInstance && !!token && (TELEGRAM_DISABLE || TELEGRAM_SEND_ONLY)) {
  console.log('[Telegram] 🔇 Send-only mode (polling disabled by TELEGRAM_DISABLE/TELEGRAM_SEND_ONLY).');
} else if (!globalThis.botInstance && !!token && !HAVE_LOCK) {
  console.log('[Telegram] 🔇 Send-only mode (another process holds Telegram poll lock).');
} else if (!globalThis.botInstance && !token) {
  console.log('[Telegram] ⚠️ Telegram token missing. Bot not started.');
} else {
  console.log('[Telegram] ⚠️ Bot already initialized. Skipping duplicate setup.');
}

// --- EXPORTS (final clean version, no duplicates) ---
export const sendTelegramMessage = globalThis.sendTelegramMessage;
export default globalThis.sendTelegramMessage;

// ──────────────────────────────────────────────────────────────────────────────
// AI Governor bridge commands (/ai, /ai status)
// ──────────────────────────────────────────────────────────────────────────────
import http from "http";

async function fetchAiGovernorStatus() {
  return new Promise((resolve, reject) => {
    const req = http.get("http://localhost:3031/ai/status", (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        try {
          const json = JSON.parse(data);
          resolve(json);
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("error", reject);
  });
}

if (globalThis.botInstance) {
  const bot = globalThis.botInstance;
  const BOTTAG = '(?:@[A-Za-z0-9_]+)?';
  const endOrSpace = '(?:\\s|$)';

  bot.onText(new RegExp(`^/ai${BOTTAG}(?:\\s+status)?${endOrSpace}`, 'i'), async (msg) => {
    try {
      const st = await fetchAiGovernorStatus();
      const issues = Array.isArray(st.issues) && st.issues.length ? st.issues.join(', ') : 'none';
      const holdings = st.data?.unsoldCount ?? 0;
      const msgBody =
        `🧠 <b>AI Governor</b>\n` +
        `Health: <b>${(st.health || 'unknown').toUpperCase()}</b>\n` +
        `Summary: ${st.summary || 'n/a'}\n` +
        `Last Buy: ${st.lastBuyAgo || '—'}\n` +
        `Last Sell: ${st.lastSellAgo || '—'}\n` +
        `Holdings: ${holdings}\n` +
        `Issues: ${issues}`;
      await sendHTML(bot, msg.chat.id, msgBody, { parse_mode: 'HTML', __force: true });
    } catch (e) {
      await sendHTML(
        bot,
        msg.chat.id,
        `⚠️ /ai error: ${escapeHtml(e?.message || e)}`,
        { parse_mode: 'HTML', __force: true }
      );
    }
  });
}

export { bold, code, escapeHtml as esc };
export const link = (u) => `<a href="${escapeHtml(u)}">${escapeHtml(u)}</a>`;
