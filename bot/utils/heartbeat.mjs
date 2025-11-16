// Robust heartbeat writer: mkdir -p + per-PID tmp + atomic rename + quiet errors
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';

function nowIso() { return new Date().toISOString(); }

async function ensureDirFor(filePath) {
  try { await fsp.mkdir(path.dirname(filePath), { recursive: true }); }
  catch {}
}

async function atomicWriteJSON(file, obj) {
  await ensureDirFor(file);
  const tmp = `${file}.${process.pid}.tmp`;
  const data = JSON.stringify(obj, null, 2);
  try {
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, file);
  } catch {
    // If we lost a race, best-effort fallback
    try { await fsp.writeFile(file, data); } catch {}
  } finally {
    try { await fsp.rm(tmp); } catch {}
  }
}

async function writeTxt(file, text) {
  await ensureDirFor(file);
  try { await fsp.writeFile(file, text); } catch {}
}

/**
 * Legacy-compatible one-shot writer used by some callers.
 * Writes heartbeat JSON + updates txt "tick" once.
 */
export async function touchHeartbeat({
  jsonPath = path.resolve(process.cwd(), 'data/heartbeat.json'),
  txtPath  = path.resolve(process.cwd(), 'data/heartbeat.txt'),
  label    = 'mint',
  extra    = {},
} = {}) {
  const mem = process.memoryUsage?.();
  const payload = {
    ts: nowIso(),
    t: Date.now(),
    pid: process.pid,
    ppid: process.ppid,
    label,
    hostname: os.hostname?.() || 'localhost',
    uptimeSec: Math.round(process.uptime?.() || 0),
    rssMB: mem ? Math.round((mem.rss || 0) / (1024 * 1024)) : undefined,
    ...extra,
  };
  await atomicWriteJSON(jsonPath, payload);
  await writeTxt(txtPath, String(Date.now()));
  return payload;
}

/**
 * Interval heartbeat. Returns a stop function.
 */
export function startHeartbeat({
  jsonPath = path.resolve(process.cwd(), 'data/heartbeat.json'),
  txtPath  = path.resolve(process.cwd(), 'data/heartbeat.txt'),
  label    = 'mint',
  intervalMs = 60_000,
  extra    = {},
} = {}) {
  const tick = async () => {
    try { await touchHeartbeat({ jsonPath, txtPath, label, extra }); } catch {}
  };
  tick(); // immediate
  const t = setInterval(tick, Math.max(1000, intervalMs));
  t.unref?.();
  console.log(`[heartbeat:${label}] ticking every ${intervalMs}ms -> ${txtPath} (number)`);
  return () => clearInterval(t);
}

// Back-compat names some code may import directly:
export async function writeHeartbeatJSON(file, obj) { return atomicWriteJSON(file, obj); }
export async function writeHeartbeatTxt(file, text)  { return writeTxt(file, text); }

export default startHeartbeat;
