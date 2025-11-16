// File: scripts/progress.mjs
// 🧩 Progress Tracker CLI — 2025-10-20 Elite Pro Edition
// - Auto-creates baseline data/progress.json if missing
// - Adds "summary" / "--summary" flag
// - Compatible with Telegram / JSON / CLI use

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { renderProgress } from '../tools/progressRender.mjs';

const ROOT = process.cwd();
const FILE = path.join(ROOT, 'data', 'progress.json');

/* ─────────────── baseline template ─────────────── */
const BASELINE_PROGRESS = {
  updated_at: new Date().toISOString(),
  status_enum: ["todo", "in_progress", "done"],
  phases: [
    {
      id: "P0", name: "Ground Truth & Hygiene",
      tasks: [
        { id: "P0-1", title: "Repo snapshot/restore point", status: "done" },
        { id: "P0-2", title: ".env audit + keys", status: "done" },
        { id: "P0-3", title: "PM2 clean boot", status: "done" },
        { id: "P0-4", title: "Doctor/heartbeat running", status: "done" },
        { id: "P0-5", title: "Telegram env fixed", status: "todo" }
      ]
    },
    {
      id: "P1", name: "Fast-Mode Profit (MVP)",
      tasks: [
        { id: "P1-1", title: "LP gate ≥ 0.20 SOL", status: "done" },
        { id: "P1-2", title: "Impact/slippage caps", status: "done" },
        { id: "P1-3", title: "Simple autosell ladder", status: "done" },
        { id: "P1-4", title: "Per-mint retry 15s (60s window)", status: "done" },
        { id: "P1-5", title: "First realized green trade logged", status: "todo" }
      ]
    },
    {
      id: "P2", name: "Reliability & Speed",
      tasks: [
        { id: "P2-1", title: "Pre-warm clients (Jup/DEX raw)", status: "done" },
        { id: "P2-2", title: "RPC hedge send/confirm", status: "done" },
        { id: "P2-3", title: "429 backoff + mint quota", status: "done" },
        { id: "P2-4", title: "Watchdog no-activity restart", status: "done" },
        { id: "P2-5", title: "Jito sender adapter (no-op)", status: "todo" },
        { id: "P2-6", title: "Jito ShredStream (research)", status: "todo" }
      ]
    },
    {
      id: "P3", name: "Smart Entry (Exitability Gate)",
      tasks: [
        { id: "P3-1", title: "Direct route readiness (Raydium/Meteora)", status: "done" },
        { id: "P3-2", title: "LP trend window rising", status: "done" },
        { id: "P3-3", title: "Quarantine dead mints", status: "done" }
      ]
    },
    {
      id: "P4", name: "Profit-Tuned Autosell",
      tasks: [
        { id: "P4-1", title: "TP1/TP2 + trailing", status: "done" },
        { id: "P4-2", title: "Exit probe + venue hop", status: "done" }
      ]
    },
    {
      id: "P5", name: "AI Copilot (Rules + Learning)",
      tasks: [
        { id: "P5-0", title: "AI gates wired in handleMint", status: "todo" },
        { id: "P5-1", title: "AI Bridge (HMAC) running", status: "in_progress" },
        { id: "P5-2", title: "Copilot daemon (rules-first) live", status: "todo" },
        { id: "P5-3", title: "Auto-tune thresholds within bounds", status: "todo" }
      ]
    },
    {
      id: "P6", name: "Observability & Ops",
      tasks: [
        { id: "P6-1", title: "Attempts/missed/PNL dashboard + TG cmds", status: "in_progress" },
        { id: "P6-2", title: "Per-venue stats + daily summary", status: "todo" }
      ]
    },
    {
      id: "P7", name: "Capital Scaling & Risk",
      tasks: [
        { id: "P7-1", title: "Position sizing ladder", status: "todo" },
        { id: "P7-2", title: "Daily drawdown stop", status: "todo" }
      ]
    }
  ]
};

/* ─────────────── core IO ─────────────── */
function ensureBaseline() {
  if (!fs.existsSync(FILE)) {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(BASELINE_PROGRESS, null, 2));
    console.log(`🆕 Created baseline progress.json → ${FILE}`);
  }
}
function load() {
  ensureBaseline();
  const raw = fs.readFileSync(FILE, 'utf8');
  return JSON.parse(raw);
}
function save(obj) {
  obj.updated_at = new Date().toISOString();
  fs.writeFileSync(FILE, JSON.stringify(obj, null, 2));
}

/* ─────────────── utilities ─────────────── */
function print(obj) { console.log(JSON.stringify(obj, null, 2)); }
function help() {
  console.log(`
Usage:
  node scripts/progress.mjs show
  node scripts/progress.mjs list [PHASE_ID]
  node scripts/progress.mjs set <TASK_ID> <STATUS> [NOTE...]
  node scripts/progress.mjs note <TASK_ID> <NOTE...>
  node scripts/progress.mjs stats
  node scripts/progress.mjs summary          # emoji summary only
  node scripts/progress.mjs scan [--brief|--json]
  node scripts/progress.mjs scan:update
  node scripts/progress.mjs render
  node scripts/progress.mjs send
`);
}

/* ─────────────── basic stats & summary ─────────────── */
function calcStats(prog) {
  let todo=0, inprog=0, done=0, total=0;
  for (const ph of prog.phases) {
    for (const t of ph.tasks) {
      total++;
      if (t.status === 'done') done++;
      else if (t.status === 'in_progress') inprog++;
      else todo++;
    }
  }
  const pct = n => total ? (100 * n / total).toFixed(1) : '0.0';
  return { total, done, inprog, todo, pct };
}
function cmdStats() {
  const prog = load();
  const s = calcStats(prog);
  console.log(`📊 Progress Stats
  ✅ done:        ${s.done}/${s.total} (${s.pct(s.done)}%)
  🔄 in_progress: ${s.inprog}/${s.total} (${s.pct(s.inprog)}%)
  ⏳ todo:        ${s.todo}/${s.total} (${s.pct(s.todo)}%)
Updated: ${prog.updated_at}`);
}
function cmdSummary() {
  const prog = load();
  const s = calcStats(prog);
  console.log(`📊 Progress — ✅ ${s.pct(s.done)}% done | 🔄 ${s.pct(s.inprog)}% in progress | ⏳ ${s.pct(s.todo)}% todo`);
}

/* ─────────────── other existing commands ─────────────── */
function findTask(prog, taskId) {
  for (const ph of prog.phases) for (const t of ph.tasks) if (t.id === taskId) return { phase: ph, task: t };
  return null;
}
function findPhase(prog, id) { return prog.phases.find(p => p.id === id) || null; }
function cmdShow() { print(load()); }
function cmdList(phaseId) {
  const prog = load();
  if (!phaseId) for (const ph of prog.phases) {
    console.log(`# ${ph.id} — ${ph.name}`);
    for (const t of ph.tasks) console.log(`  - [${t.status.padEnd(11)}] ${t.id}  ${t.title}`);
    console.log('');
  } else {
    const ph = findPhase(prog, phaseId);
    if (!ph) return console.error(`No phase ${phaseId}`);
    console.log(`# ${ph.id} — ${ph.name}`);
    for (const t of ph.tasks) console.log(`  - [${t.status.padEnd(11)}] ${t.id}  ${t.title}`);
  }
}
function cmdSet(taskId, status, noteParts) {
  const prog = load();
  const hit = findTask(prog, taskId);
  if (!hit) return console.error(`Task not found: ${taskId}`);
  hit.task.status = status;
  if (noteParts?.length) hit.task.notes = noteParts.join(' ');
  save(prog);
  console.log(`✔ Updated ${taskId} → ${status}${noteParts?.length ? ' | ' + hit.task.notes : ''}`);
}
function cmdNote(taskId, noteParts) {
  const prog = load();
  const hit = findTask(prog, taskId);
  if (!hit) return console.error(`Task not found: ${taskId}`);
  hit.task.notes = noteParts.join(' ');
  save(prog);
  console.log(`📝 Noted ${taskId}: ${hit.task.notes}`);
}

/* ─────────────── render + Telegram send ─────────────── */
function htmlEscape(s=''){return String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');}
async function sendToTelegram(text){
  const token=process.env.TELEGRAM_BOT_TOKEN, chatId=process.env.TELEGRAM_CHAT_ID;
  if(!token||!chatId) throw new Error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID');
  const chunks=[]; const MAX=3500;
  for(let i=0;i<text.length;i+=MAX) chunks.push(text.slice(i,i+MAX));
  for(const part of chunks){
    const html=`<pre>${htmlEscape(part)}</pre>`;
    const res=await fetch(`https://api.telegram.org/bot${token}/sendMessage`,{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({chat_id:chatId,text:html,parse_mode:'HTML',disable_web_page_preview:true})
    });
    if(!res.ok){const body=await res.text();throw new Error(`Telegram error ${res.status}: ${body}`);}
  }
}
function cmdRender(){const prog=load();console.log(renderProgress(prog));}
async function cmdSend(){const prog=load();await sendToTelegram(renderProgress(prog));console.log('✔ Sent /progress to Telegram');}

/* ─────────────── CLI entry ─────────────── */
const [,, sub, a, b, ...rest] = process.argv;
(async ()=>{
  switch(sub){
    case 'show': cmdShow(); break;
    case 'list': cmdList(a); break;
    case 'set': cmdSet(a,b,rest); break;
    case 'note': cmdNote(a,[b,...rest]); break;
    case 'stats': cmdStats(); break;
    case 'summary': cmdSummary(); break;
    case '--summary': cmdSummary(); break;
    case 'render': cmdRender(); break;
    case 'send': await cmdSend(); break;
    default: help();
  }
})();
