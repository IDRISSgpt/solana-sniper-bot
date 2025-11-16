// File: scripts/monitor-rate.mjs
// Lightweight real-time dashboard for mintListener throughput & health.
// - Streams `pm2 logs sniper` (or a fallback file) and renders a 10s live dashboard
// - Parses [RATE], [TELEMETRY], [ADAPT], and [skip] lines
// - Shows moving-window stats + simple ASCII sparklines
//
// Usage:
//   node scripts/monitor-rate.mjs                # live from `pm2 logs sniper`
//   LOG_FILE=./data/mintDebug.log node scripts/monitor-rate.mjs   # tail a file instead
//
// Notes:
// - No external deps. Pure Node.js (>=18).
// - Safe to run alongside the bot; it is read-only.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import os from 'node:os';
import path from 'node:path';

/* --------------------------- Config --------------------------- */
const PM2_APP_NAME = process.env.APP_NAME || 'sniper';
const LOG_FILE = process.env.LOG_FILE || ''; // optional: path to a file to tail instead of pm2
const RENDER_INTERVAL_MS = Number(process.env.RENDER_INTERVAL_MS || 10_000);
const WINDOW_SIZE = Number(process.env.WINDOW_SIZE || 60);        // samples kept per metric
const SKIP_WINDOW_MS = Number(process.env.SKIP_WINDOW_MS || 60_000); // rolling window for skip counters

/* --------------------------- State ---------------------------- */
// Rolling arrays for sparklines
const state = {
  // From [RATE]
  budgetCur: [],   // current tokens
  budgetMax: [],   // max tokens
  inflight: [],
  cap: [],
  // From [TELEMETRY]
  avgLatency: [],  // ms
  successPct: [],  // %
  failRate: [],    // %
  // Adapt events
  adaptEvents: [], // keep last 20 strings
  // Skips per category in rolling window
  skips: {
    inflight_cap: [],
    budget_exhausted: [],
    enqueued: [],
  },
  // Totals (best-effort from logs)
  totals: {
    totalLogs: 0,
    mints: 0,
    skipped: 0,
  }
};

function pushRolling(arr, v, limit = WINDOW_SIZE) {
  arr.push(v);
  while (arr.length > limit) arr.shift();
}
function now() { return Date.now(); }

function pushSkip(kind) {
  const arr = state.skips[kind] || (state.skips[kind] = []);
  arr.push(now());
  // prune older than SKIP_WINDOW_MS
  const cutoff = now() - SKIP_WINDOW_MS;
  while (arr.length && arr[0] < cutoff) arr.shift();
}
function countRecent(arr) {
  const cutoff = now() - SKIP_WINDOW_MS;
  let i = arr.length - 1, c = 0;
  for (; i >= 0; i--) if (arr[i] >= cutoff) c++; else break;
  return c;
}

/* ------------------------ Line Parsers ------------------------ */
// [mintListener] [RATE] budget=950/1000 inflight=7 cap=8 totalLogs=... skipped=... mints=...
const rateRe = /\[mintListener\]\s+\[RATE\]\s+budget=(\d+)\s*\/\s*(\d+)\s+inflight=(\d+)\s+cap=(\d+)(?:\s+totalLogs=(\d+)\s+skipped=(\d+)\s+mints=(\d+))?/i;

// [mintListener] [TELEMETRY] avgLatency=270ms success=98.5% failRate=1.50% inflightCap=8
const telRe = /\[mintListener\]\s+\[TELEMETRY\]\s+avgLatency=(\d+)ms\s+success=([\d.]+)%\s+failRate=([\d.]+)%\s+inflightCap=(\d+)/i;

// [mintListener] [ADAPT] inflightBoost -> newCap=9 avgLatency=270ms failRate=0.80%
const adaptRe = /\[mintListener\]\s+\[ADAPT\]\s+(.*?)\s*->\s*newCap=(\d+)\s+avgLatency=(\d+)ms\s+failRate=([\d.]+)%/i;

// [mintListener] [skip] parse_inflight_cap -> inflight=8 | cap=8 | ...
const skipInflightRe = /\[mintListener\]\s+\[skip\]\s+parse_inflight_cap\b/i;

// [mintListener] [skip] parse_budget_exhausted -> sig="..." | tokens=... | cap=...
const skipBudgetRe = /\[mintListener\]\s+\[skip\]\s+parse_budget_exhausted\b/i;

// [mintListener] [skip] parse_enqueued -> ...
const skipEnqueuedRe = /\[mintListener\]\s+\[skip\]\s+parse_enqueued\b/i;

// Legacy totals (optional)
// [mintListener] 📊 Logs: 1234 | Mints: 56 | Skipped: 78
const totalsRe = /\[mintListener\]\s+📊\s+Logs:\s+(\d+)\s+\|\s+Mints:\s+(\d+)\s+\|\s+Skipped:\s+(\d+)/i;

function handleLine(line) {
  try {
    // RATE
    let m = rateRe.exec(line);
    if (m) {
      const [, bCur, bMax, infl, cap, tLogs, tSkip, tMints] = m;
      pushRolling(state.budgetCur, Number(bCur));
      pushRolling(state.budgetMax, Number(bMax));
      pushRolling(state.inflight, Number(infl));
      pushRolling(state.cap, Number(cap));
      if (tLogs) state.totals.totalLogs = Number(tLogs);
      if (tSkip) state.totals.skipped = Number(tSkip);
      if (tMints) state.totals.mints = Number(tMints);
      return;
    }

    // TELEMETRY
    m = telRe.exec(line);
    if (m) {
      const [, lat, succ, fail, cap] = m;
      pushRolling(state.avgLatency, Number(lat));
      pushRolling(state.successPct, Number(succ));
      pushRolling(state.failRate, Number(fail));
      pushRolling(state.cap, Number(cap)); // keep cap fresh
      return;
    }

    // ADAPT
    m = adaptRe.exec(line);
    if (m) {
      const [, action, newCap, lat, fail] = m;
      const msg = `${new Date().toLocaleTimeString()} ${action} -> cap=${newCap} lat=${lat}ms fail=${fail}%`;
      state.adaptEvents.push(msg);
      while (state.adaptEvents.length > 20) state.adaptEvents.shift();
      pushRolling(state.cap, Number(newCap));
      return;
    }

    // SKIPS
    if (skipInflightRe.test(line)) pushSkip('inflight_cap');
    else if (skipBudgetRe.test(line)) pushSkip('budget_exhausted');
    else if (skipEnqueuedRe.test(line)) pushSkip('enqueued');

    // Totals (legacy line)
    m = totalsRe.exec(line);
    if (m) {
      const [, logs, mints, skipped] = m;
      state.totals.totalLogs = Number(logs);
      state.totals.mints = Number(mints);
      state.totals.skipped = Number(skipped);
    }
  } catch { /* ignore parse errors */ }
}

/* ----------------------- Log Source Setup ---------------------- */
function startPm2Stream() {
  // Use `--lines 0` to avoid history; `--raw` keeps messages uncluttered.
  const child = spawn('pm2', ['logs', PM2_APP_NAME, '--lines', '0', '--raw'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  child.on('error', (e) => {
    console.error('[monitor] pm2 spawn failed:', e?.message || e);
    process.exit(1);
  });
  return child.stdout;
}

function startFileTail(file) {
  // Portable minimal tail: we read the file end and watch for appends
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) {
    console.error('[monitor] file not found:', abs);
    process.exit(1);
  }
  let pos = fs.statSync(abs).size;
  const out = new (require('stream').PassThrough)();

  function pump() {
    try {
      const st = fs.statSync(abs);
      if (st.size > pos) {
        const stream = fs.createReadStream(abs, { start: pos, end: st.size - 1, encoding: 'utf8' });
        stream.on('data', (chunk) => out.write(chunk));
        stream.on('end', () => { pos = st.size; });
      }
    } catch {}
  }
  fs.watch(abs, { persistent: true }, () => pump());
  // Prime
  pump();
  // Periodic in case watch misses an event
  setInterval(pump, 1500).unref?.();
  return out;
}

const sourceStream = LOG_FILE ? startFileTail(LOG_FILE) : startPm2Stream();
const rl = readline.createInterface({ input: sourceStream });
rl.on('line', handleLine);

/* ------------------------- Rendering -------------------------- */
function pad(s, n) { s = String(s); return s.length >= n ? s : s + ' '.repeat(n - s.length); }
function lpad(s, n) { s = String(s); return s.length >= n ? s : ' '.repeat(n - s.length) + s; }

// Simple ascii sparkline (0-8 levels using ▁▂▃▄▅▆▇█). Avoid colors for portability.
const blocks = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
function spark(arr) {
  if (!arr || !arr.length) return '';
  const min = Math.min(...arr);
  const max = Math.max(...arr);
  const range = Math.max(1e-9, max - min);
  const scaled = arr.map(v => Math.round(((v - min) / range) * 8));
  return scaled.map(i => blocks[Math.max(0, Math.min(8, i))]).join('');
}

function last(arr, d = 0) { return arr.length ? arr[arr.length - 1] : d; }
function avg(arr) { return arr.length ? (arr.reduce((a,b)=>a+b,0) / arr.length) : 0; }

function render() {
  // Gather current metrics
  const curBudget = last(state.budgetCur, 0);
  const maxBudget = Math.max(last(state.budgetMax, 0), curBudget);
  const curInflight = last(state.inflight, 0);
  const curCap = last(state.cap, 0);
  const curLat = last(state.avgLatency, 0);
  const curSucc = last(state.successPct, 0);
  const curFail = last(state.failRate, 0);
  const inflightSkips = countRecent(state.skips.inflight_cap || []);
  const budgetSkips = countRecent(state.skips.budget_exhausted || []);
  const enqSkips = countRecent(state.skips.enqueued || []);

  const header =
`┌───────────────────────────────────────── MintListener Monitor ─────────────────────────────────────────┐
│ Source: ${pad(LOG_FILE ? `file:${LOG_FILE}` : `pm2:${PM2_APP_NAME}`, 30)}  Host: ${pad(os.hostname?.() || 'unknown', 18)}  Window: ${pad(`${WINDOW_SIZE} samples`, 14)} │
└────────────────────────────────────────────────────────────────────────────────────────────────────────┘`;

  const row1 =
`Budget  : ${lpad(curBudget, 5)} / ${lpad(maxBudget, 5)}   ${spark(state.budgetCur)}  (max ${spark(state.budgetMax)})`;
  const row2 =
`Inflight: ${lpad(curInflight, 5)} / cap ${lpad(curCap, 3)}   ${spark(state.inflight)}  (cap ${spark(state.cap)})`;
  const row3 =
`Latency : ${lpad(`${Math.round(curLat)}ms`, 7)}   ${spark(state.avgLatency)}   Success: ${lpad(`${curSucc.toFixed(2)}%`, 7)}  Fail: ${lpad(`${curFail.toFixed(2)}%`, 7)}`;

  const totals =
`Totals  : logs=${lpad(state.totals.totalLogs, 7)}  mints=${lpad(state.totals.mints, 6)}  skipped=${lpad(state.totals.skipped, 6)}`;

  const skips =
`Skips(∼${Math.round(SKIP_WINDOW_MS/1000)}s): inflight_cap=${lpad(inflightSkips, 4)}  budget=${lpad(budgetSkips, 4)}  enqueued=${lpad(enqSkips, 4)}`;

  const adaptTail = state.adaptEvents.slice(-3).map(s => ` • ${s}`).join('\n') || ' • (none yet)';

  // Clear screen + render
  process.stdout.write('\x1b[2J\x1b[H'); // cls + home
  console.log(header);
  console.log(row1);
  console.log(row2);
  console.log(row3);
  console.log(totals);
  console.log(skips);
  console.log('\nRecent adapt events:');
  console.log(adaptTail);
  console.log('\nHints: ');
  console.log(' - If budget keeps hitting 0 with many budget skips, increase PARSE_BUDGET_PER_MIN or token refill rate.');
  console.log(' - If inflight skips persist, adaptive cap may be too low, or RPC latency high.');
  console.log(' - Watch avgLatency; if >900ms often, consider reducing cap or improving RPC.');
}

// Periodic render
setInterval(render, RENDER_INTERVAL_MS).unref?.();

// Also render soon after start, then after a small warmup
setTimeout(render, 1500).unref?.();
setTimeout(render, 5000).unref?.();
