// scripts/heartbeat-watch.mjs
// PM2 watchdog for a heartbeat file. Restarts (or starts) TARGET if stale.
// Uses PM2 programmatic API (no stdout parsing), with cooldown + window guardrails.

import fs from 'fs';
import path from 'path';
import pm2 from 'pm2';

const TARGET = process.env.TARGET_NAME || 'sniper';
const FILE = path.isAbsolute(process.env.HEARTBEAT_FILE || '')
  ? (process.env.HEARTBEAT_FILE || '')
  : path.resolve(process.cwd(), process.env.HEARTBEAT_FILE || './data/heartbeat.txt');

const THRESH_MS   = Number(process.env.HEARTBEAT_MAX_AGE_MS || 180000); // stale after 3m
const INTERVAL_MS = Number(process.env.HEARTBEAT_POLL_MS || 60000);     // check every 60s

// guardrails to prevent restart storms
const COOLDOWN_MS      = Number(process.env.HB_RESTART_COOLDOWN_MS || 120000); // 2m
const MAX_RESTARTS_WIN = Number(process.env.HB_MAX_RESTARTS_WINDOW || 3);
const WIN_MS           = Number(process.env.HB_RESTART_WINDOW_MS || 15 * 60 * 1000); // 15m

let lastRestartAt = 0;
const restartTimes = [];

function now(){ return Date.now(); }
function log(...a){ console.log('[hb-watch]', ...a); }
function warn(...a){ console.warn('[hb-watch]', ...a); }
function err(...a){ console.error('[hb-watch]', ...a); }

// ---------- heartbeat reading ----------

function readStampFromJsonOrNumber(raw) {
  const t = Number(raw);
  if (Number.isFinite(t) && t > 0) return t;
  try {
    const js = JSON.parse(raw);
    if (typeof js.t === 'number') return js.t;
    if (js.ts) {
      const d = Date.parse(js.ts);
      if (Number.isFinite(d)) return d;
    }
  } catch {}
  return null;
}

function readStamp() {
  try {
    const raw = fs.readFileSync(FILE, 'utf8').trim();
    const parsed = readStampFromJsonOrNumber(raw);
    if (parsed) return parsed;

    // fallback: file mtime
    const st = fs.statSync(FILE);
    const mtimeMs = st.mtimeMs || st.mtime?.getTime?.();
    if (Number.isFinite(mtimeMs)) return mtimeMs;
    return null;
  } catch {
    return null;
  }
}

// ---------- PM2 helpers (programmatic API, no shell) ----------

function pm2Connect() {
  return new Promise((resolve, reject) => {
    pm2.connect(err => err ? reject(err) : resolve());
  });
}

function pm2DisconnectSafe() {
  try { pm2.disconnect(); } catch {}
}

function pm2List() {
  return new Promise((resolve, reject) => {
    pm2.list((err, list) => err ? reject(err) : resolve(list || []));
  });
}

function pm2Start(nameOrOpts) {
  return new Promise((resolve, reject) => {
    pm2.start(nameOrOpts, (err, proc) => err ? reject(err) : resolve(proc));
  });
}

function pm2Restart(name) {
  return new Promise((resolve, reject) => {
    pm2.restart(name, (err, proc) => err ? reject(err) : resolve(proc));
  });
}

async function pm2GetProcessByName(name) {
  const list = await pm2List();
  return list.find(p => p.name === name) || null;
}

async function pm2EnsureStartOrRestart(name) {
  // Try to find existing process
  const proc = await pm2GetProcessByName(name);
  if (!proc) {
    log(`process "${name}" not found — attempting start`);
    // First try ecosystem-managed named start
    try {
      await pm2Start(name);
      return 'start (named)';
    } catch {
      // Fallback to direct script path used by your repo
      try {
        await pm2Start({ name, script: 'bot/listeners/mintListener.mjs', interpreter: 'node' });
        return 'start (direct)';
      } catch (e) {
        err('pm2 start fallback failed:', e?.message || e);
        return 'error';
      }
    }
  }

  const status = proc.pm2_env?.status || 'unknown';
  if (status !== 'online') {
    log(`process "${name}" status=${status} — starting`);
    try {
      await pm2Start(name);
      return 'start';
    } catch (e) {
      err('pm2 start failed:', e?.message || e);
      return 'error';
    }
  }

  try {
    await pm2Restart(name);
    return 'restart';
  } catch (e) {
    err('pm2 restart failed:', e?.message || e);
    return 'error';
  }
}

// ---------- restart gating ----------

function canRestart() {
  const t = now();
  if (t - lastRestartAt < COOLDOWN_MS) {
    const left = Math.ceil((COOLDOWN_MS - (t - lastRestartAt)) / 1000);
    return { ok: false, reason: `cooldown ${left}s` };
  }
  // prune window list
  while (restartTimes.length && t - restartTimes[0] > WIN_MS) restartTimes.shift();
  if (restartTimes.length >= MAX_RESTARTS_WIN) {
    return { ok: false, reason: `max restarts in window (${MAX_RESTARTS_WIN}/${Math.round(WIN_MS/60000)}m)` };
  }
  return { ok: true };
}

function recordRestart() {
  lastRestartAt = now();
  restartTimes.push(lastRestartAt);
}

// ---------- main loop ----------

async function loop() {
  // ensure heartbeat dir exists (prevents ENOENT spam on first run)
  try {
    const dir = path.dirname(FILE);
    if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } catch {}

  try {
    await pm2Connect();
  } catch (e) {
    err('pm2 connect failed:', e?.message || e);
    process.exit(1);
  }

  // eslint-disable-next-line no-constant-condition
  for (;;) {
    try {
      const stamp = readStamp();
      const age = stamp ? (now() - stamp) : Infinity;

      const proc = await pm2GetProcessByName(TARGET);
      const status = proc?.pm2_env?.status || 'unknown';

      if (!proc || status !== 'online') {
        log(`"${TARGET}" status=${status} — ensuring it is running…`);
        const action = await pm2EnsureStartOrRestart(TARGET);
        if (action !== 'error') recordRestart();
      } else if (!stamp || !Number.isFinite(age) || age > THRESH_MS) {
        const msg = !stamp
          ? 'no heartbeat found'
          : `stale heartbeat age=${Math.round(age/1000)}s > ${Math.round(THRESH_MS/1000)}s`;
        const gate = canRestart();
        if (!gate.ok) {
          warn(`${msg} — NOT restarting (${gate.reason})`);
        } else {
          log(`${msg} — restarting "${TARGET}"`);
          const action = await pm2EnsureStartOrRestart(TARGET);
          if (action !== 'error') recordRestart();
        }
      } else {
        log(`"${TARGET}" healthy (age=${Math.round(age/1000)}s)`);
      }
    } catch (e) {
      err('iteration error:', e?.message || e);
    }

    await new Promise(r => setTimeout(r, INTERVAL_MS));
  }
}

process.on('SIGINT', () => { pm2DisconnectSafe(); process.exit(0); });
process.on('SIGTERM', () => { pm2DisconnectSafe(); process.exit(0); });

loop().catch(e => {
  err('watch loop crashed:', e?.stack || e?.message || e);
  pm2DisconnectSafe();
  process.exit(1);
});
