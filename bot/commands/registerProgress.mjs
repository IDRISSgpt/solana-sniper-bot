// File: bot/commands/registerProgress.mjs
//
// Telegram commands for repo progress tracking.
// - /progress               → pretty checklist (rendered via tools/progressRender.mjs, with safe fallback)
// - /progress_json          → raw JSON from data/progress.json
// - /progress_stats         → counts + % by status
// - /progress_scan          → repo scan (read-only summary)
// - /progress_scan_update   → scan and auto-mark matching tasks as done
// - /progress_set <ID> <STATUS> [NOTE...]
// - /progress_note <ID> <NOTE...]
// - /progress_help          → brief help
//
// Admin guard (optional):
//   - TG_PROGRESS_ANYONE=true  → allow everyone to mutate
//   - TG_PROGRESS_ADMINS=123,456 (Telegram user IDs) → allow list
//
// Notes:
// - Reads/writes ./data/progress.json (creates directory if needed)
// - Sends long messages in safe 3500-char chunks in <pre> blocks (HTML-escaped)
// - Uses bot.sendMessage when available; otherwise falls back to globalThis.sendTelegramMessage(html,...)
//   (fallback cannot target arbitrary chat IDs; it will use your global default)

import 'dotenv/config';
import fs from 'fs';
import path from 'path';

// ---------- render (safe fallback if tools/progressRender.mjs missing) ----------
let renderProgress = null;
try {
  ({ renderProgress } = await import('../../tools/progressRender.mjs'));
} catch {
  renderProgress = (prog) => {
    const lines = [];
    lines.push(`# Progress (${prog?.updated_at || 'n/a'})`);
    for (const ph of prog?.phases || []) {
      lines.push(`\n== ${ph.title || 'Phase'} ==`);
      for (const t of ph.tasks || []) {
        const box = t.status === 'done' ? '[x]' : t.status === 'in_progress' ? '[-]' : '[ ]';
        lines.push(`${box} ${t.id || '?'} — ${t.title || 'Untitled'}${t.notes ? `  // ${t.notes}` : ''}`);
      }
    }
    return lines.join('\n');
  };
}

// ---------- paths / io ----------
const ROOT = process.cwd();
const FILE = path.join(ROOT, 'data', 'progress.json');

function ensureDir(p) {
  try { fs.mkdirSync(path.dirname(p), { recursive: true }); } catch {}
}

function loadProgress() {
  try {
    const raw = fs.readFileSync(FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return { phases: [], status_enum: ['todo', 'in_progress', 'done'], updated_at: null };
  }
}

function saveProgress(obj) {
  try {
    ensureDir(FILE);
    obj.updated_at = new Date().toISOString();
    const tmp = `${FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, FILE);
    return true;
  } catch { return false; }
}

// ---------- utils ----------
function htmlEscape(s='') {
  return String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
}

async function sendLong(bot, chatId, text) {
  const MAX = 3500;
  for (let i = 0; i < text.length; i += MAX) {
    const part = text.slice(i, i + MAX);
    const payload = `<pre>${htmlEscape(part)}</pre>`;
    if (bot?.sendMessage) {
      await bot.sendMessage(chatId, payload, { parse_mode: 'HTML', disable_web_page_preview: true }).catch(()=>{});
    } else if (globalThis.sendTelegramMessage) {
      await globalThis.sendTelegramMessage(payload, { parse_mode: 'HTML', disable_web_page_preview: true });
    }
  }
}

function findTask(prog, id) {
  for (const ph of prog.phases || []) {
    for (const t of ph.tasks || []) {
      if (String(t.id) === String(id)) return { phase: ph, task: t };
    }
  }
  return null;
}

function stats(prog) {
  let todo=0, inprog=0, done=0, total=0;
  for (const ph of prog.phases || []) {
    for (const t of ph.tasks || []) {
      total++;
      if (t.status === 'done') done++;
      else if (t.status === 'in_progress') inprog++;
      else todo++;
    }
  }
  const pct = (n) => total ? (100*n/total).toFixed(1) : '0.0';
  return `Total tasks: ${total}
  ✅ done:        ${done} (${pct(done)}%)
  🔄 in_progress: ${inprog} (${pct(inprog)}%)
  ⏳ todo:        ${todo} (${pct(todo)}%)
Updated: ${prog.updated_at || 'n/a'}`;
}

// ---------- admin gate ----------
const ANYONE = String(process.env.TG_PROGRESS_ANYONE ?? 'false') === 'true';
const ADMINS = new Set(
  String(process.env.TG_PROGRESS_ADMINS || '')
    .split(/[,\s]+/)
    .map(s => s.trim())
    .filter(Boolean)
);

function isAdmin(msg) {
  if (ANYONE) return true;
  const uid = String(msg?.from?.id ?? '');
  if (!uid) return false;
  return ADMINS.has(uid);
}

function requireAdmin(bot, msg, chatId) {
  if (isAdmin(msg)) return true;
  const note = '⛔ This action is restricted.\nGrant access via TG_PROGRESS_ANYONE=true or TG_PROGRESS_ADMINS.';
  if (bot?.sendMessage) {
    bot.sendMessage(chatId, `<pre>${htmlEscape(note)}</pre>`, { parse_mode: 'HTML', disable_web_page_preview: true }).catch(()=>{});
  } else if (globalThis.sendTelegramMessage) {
    globalThis.sendTelegramMessage(`<pre>${htmlEscape(note)}</pre>`, { parse_mode: 'HTML', disable_web_page_preview: true });
  }
  return false;
}

// ---------- repo scan (lightweight; read-only FS heuristics) ----------
function exists(p){ try { return fs.existsSync(p); } catch { return false; } }
function readSafe(p){ try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } }
function hasAll(src, needles){ return needles.every(n => src.includes(n)); }

const CHECKS = [
  { key: 'rpcRouter',   file: 'bot/utils/rpcRouter.mjs',  needles: ['broadcastHedge','withRpcHedge','RPC_BROADCAST_STRATEGY','pickHealthy','markFailure'], summary: 'RPC router hedging + health/cooldowns' },
  { key: 'mintListener',file: 'bot/utils/mintListener.mjs', needles: ['BASE_DENYLIST','MINT_PARSE_TX_MAX_PER_MIN','looksLikeMint','getParsedTransaction','TOKEN_2019'], summary: 'Mint listener: denylist + parse budget + filter' },
  { key: 'wsLiqProbe',  file: 'bot/listeners/wsLiqProbe.mjs', needles: ['withJupQuotaForMint','SKIP_GENERAL_PROBE','extractValidMint','clampBackoff','reportMintBackoff'], summary: 'WS route probe: quotas + skips + guards' },
  { key: 'poolListener',file: 'bot/listeners/poolListener.mjs', needles: ['POOL_BYPASS_ON_ROUTE','routeIsReady','DEX_ALLOWLIST','fetchPairs','watchMap'], summary: 'Pool listener: Dexscreener + route bypass + allowlist' },
  { key: 'nativeMintListener', file: 'bot/listeners/nativeMintListener.mjs', needles: ['NATIVE_MINT_LISTENER','looksLikeEarlyLogs','getDexscreenerSymbol','probeLiquidityAndBuy','onLogs'], summary: 'Native mint listener: early logs + guarded probe' },
  { key: 'mintGate', file: 'bot/ai/mintGate.mjs', needles: ['isLikelyTradable','evaluateMintGate','_wsRouteReady','_mintHints'], summary: 'MintGate AI filter integrated (routeReady + WS hints)' },
  { key: 'wsDebug',     file: 'scripts/wsDebug.mjs', needles: ['looksMinty','onLogs','TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'], summary: 'WS debug tool present' },
  { key: 'doctor',      file: 'scripts/doctor.mjs', needles: ['dryRun','auditRaydium','auditRpc','auditNet','auditListeners'], summary: 'Doctor diagnostics patched (dry-run + multi PID)' },
];

function scanRepoBrief() {
  const root = ROOT;
  const lines = [];
  let okCount = 0;
  for (const c of CHECKS) {
    const p = path.join(root, c.file);
    const present = exists(p);
    const src = present ? readSafe(p) : '';
    const ok = present && hasAll(src, c.needles);
    okCount += ok ? 1 : 0;
    const mark = ok ? '✅' : (present ? '⚠️' : '❌');
    lines.push(`${mark} ${c.key.padEnd(18)} — ${c.summary}`);
  }
  return { text: `Scan: ${okCount}/${CHECKS.length} OK\n` + lines.join('\n'), okCount };
}

function scanRepoAndUpdate() {
  const res = scanRepoBrief();
  const prog = loadProgress();
  const allowed = new Set(prog.status_enum || ['todo','in_progress','done']);

  const MATCHERS = [
    { key: 'rpcRouter',           re: /rpc.*router|hedge|cooldown/i },
    { key: 'mintListener',        re: /mint listener|initialize.*mint|init.*mint/i },
    { key: 'wsLiqProbe',          re: /ws.*liq|route probe|jupiter.*probe|ws route/i },
    { key: 'poolListener',        re: /pool listener|dexscreener|pool.*watch/i },
    { key: 'nativeMintListener',  re: /native.*mint|early.*logs/i },
    { key: 'mintGate',            re: /mintgate|ai gate|ai filter/i },
    { key: 'wsDebug',             re: /ws.*debug|logs inspector/i },
    { key: 'doctor',              re: /doctor|diagnostic|dry-?run/i },
  ];

  let updated = 0;
  for (const m of MATCHERS) {
    const chk = CHECKS.find(c => c.key === m.key);
    if (!chk) continue;
    const p = path.join(ROOT, chk.file);
    const present = exists(p);
    const src = present ? readSafe(p) : '';
    const ok = present && hasAll(src, chk.needles);
    if (!ok) continue;

    let hit = null;
    for (const ph of prog.phases || []) {
      for (const t of ph.tasks || []) {
        if (m.re.test(String(t.title || ''))) {
          hit = { phase: ph, task: t };
          break;
        }
      }
      if (hit) break;
    }
    if (!hit) continue;

    if (hit.task.status !== 'done' && allowed.has('done')) {
      hit.task.status = 'done';
      const tag = `auto (scan ${new Date().toISOString().slice(0,10)}) — ${chk.summary}`;
      hit.task.notes = hit.task.notes ? `${hit.task.notes} | ${tag}` : tag;
      updated++;
    }
  }

  if (updated > 0) saveProgress(prog);
  return { summary: `${res.text}\nProgress updated: ${updated} task(s) marked done`, updated };
}

// ---------- command attach ----------
function attach(bot) {
  if (!bot) return false;
  if (bot._progressCommandAttached) return true;

  bot.onText(/^\/progress(?:@[\w_]+)?\s*$/i, async (msg) => {
    const chatId = msg?.chat?.id ?? process.env.TELEGRAM_CHAT_ID;
    const text = renderProgress(loadProgress());
    await sendLong(bot, chatId, text);
  });

  bot.onText(/^\/progress_help(?:@[\w_]+)?\s*$/i, async (msg) => {
    const chatId = msg?.chat?.id ?? process.env.TELEGRAM_CHAT_ID;
    const help = [
      '/progress                    — pretty checklist',
      '/progress_json               — raw progress.json',
      '/progress_stats              — counters',
      '/progress_scan               — repo scan (read-only)',
      '/progress_scan_update        — scan & mark done (admin)',
      '/progress_set <ID> <STATUS> [NOTE]  — set status (admin)',
      '/progress_note <ID> <NOTE>          — append/replace note (admin)',
    ].join('\n');
    await sendLong(bot, chatId, help);
  });

  bot.onText(/^\/progress_json(?:@[\w_]+)?\s*$/i, async (msg) => {
    const chatId = msg?.chat?.id ?? process.env.TELEGRAM_CHAT_ID;
    const raw = JSON.stringify(loadProgress(), null, 2);
    await sendLong(bot, chatId, raw);
  });

  bot.onText(/^\/progress_stats(?:@[\w_]+)?\s*$/i, async (msg) => {
    const chatId = msg?.chat?.id ?? process.env.TELEGRAM_CHAT_ID;
    const s = stats(loadProgress());
    await sendLong(bot, chatId, s);
  });

  bot.onText(/^\/progress_set(?:@[\w_]+)?\s+(\S+)\s+(\S+)(?:\s+([\s\S]+))?$/i, async (msg, m) => {
    const chatId = msg?.chat?.id ?? process.env.TELEGRAM_CHAT_ID;
    if (!requireAdmin(bot, msg, chatId)) return;
    const [, taskId, status, note] = m;
    const prog = loadProgress();
    const hit = findTask(prog, taskId);
    if (!hit) return sendLong(bot, chatId, `Task not found: ${taskId}`);
    const allowed = new Set(prog.status_enum || ['todo','in_progress','done']);
    if (!allowed.has(status)) return sendLong(bot, chatId, `Invalid status: ${status}`);
    hit.task.status = status;
    if (note) hit.task.notes = note.trim();
    saveProgress(prog);
    await sendLong(bot, chatId, `✔ Updated ${taskId} → ${status}${note ? ' | ' + note : ''}`);
  });

  bot.onText(/^\/progress_note(?:@[\w_]+)?\s+(\S+)\s+([\s\S]+)$/i, async (msg, m) => {
    const chatId = msg?.chat?.id ?? process.env.TELEGRAM_CHAT_ID;
    if (!requireAdmin(bot, msg, chatId)) return;
    const [, taskId, note] = m;
    const prog = loadProgress();
    const hit = findTask(prog, taskId);
    if (!hit) return sendLong(bot, chatId, `Task not found: ${taskId}`);
    hit.task.notes = String(note || '').trim();
    saveProgress(prog);
    await sendLong(bot, chatId, `📝 Noted ${taskId}: ${hit.task.notes}`);
  });

  bot.onText(/^\/progress_scan(?:@[\w_]+)?\s*$/i, async (msg) => {
    const chatId = msg?.chat?.id ?? process.env.TELEGRAM_CHAT_ID;
    const { text } = scanRepoBrief();
    await sendLong(bot, chatId, text);
  });

  bot.onText(/^\/progress_scan_update(?:@[\w_]+)?\s*$/i, async (msg) => {
    const chatId = msg?.chat?.id ?? process.env.TELEGRAM_CHAT_ID;
    if (!requireAdmin(bot, msg, chatId)) return;
    const { summary } = scanRepoAndUpdate();
    await sendLong(bot, chatId, summary);
  });

  bot._progressCommandAttached = true;
  try { (globalThis.logger?.info ?? console.log)('[TG] /progress* commands attached'); } catch {}
  return true;
}

export default function registerProgress(bot) { return attach(bot); }

const maybe = globalThis?.botInstance;
if (maybe) {
  attach(maybe);
} else {
  let tries = 0;
  const timer = setInterval(() => {
    if (attach(globalThis?.botInstance) || ++tries > 60) clearInterval(timer);
  }, 500);
}
