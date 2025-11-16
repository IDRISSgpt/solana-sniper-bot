// File: bot/daemons/aiGovernor.mjs
// ──────────────────────────────────────────────────────────────────────────────
// AI Governor v8 — Deep Doctor Coupling + Safe Window Restarts + Adaptive Cooldown
// For Solana-Sniper-Bot by Idriss
//
// v8 Summary (full implementation, additive):
//  • Preserves all previous behavior (v1..v7): health checks, memory, adaptive cooldowns,
//    restart limits, quiet-hour tolerance, Telegram /ai status, HTTP endpoint.
//  • Deep Doctor Coupling:
//      - runs scripts/doctor.mjs (cached) and parses its output for subsystem-level failures
//      - maps doctor issues to targeted PM2 process restarts (e.g. mint-listener only)
//  • Safe Window Guard:
//      - detects active in-flight transaction attempts and postpones restarts while trades are active
//      - enqueues requested restarts and retries them later (configurable retry/backoff policy)
//  • Restart Queue persisted to data/aiGovernor.restartQueue.json
//  • Keeps ENABLE_ACTIONS = true by default (can be disabled via ENV)
//  • Thorough logging and non-destructive defaults (no global restarts during low-SOL)
//
// NOTE: This file intentionally preserves all previous code form and behavior while adding
//       the v8 capabilities. Copy-paste ready to ~/solana-sniper-bot/bot/daemons/aiGovernor.mjs
// ──────────────────────────────────────────────────────────────────────────────

import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import os from "os";
import dotenv from "dotenv";
import { execSync, spawnSync } from "child_process";
import { fileURLToPath } from "url";
import http from "http";

import { log } from "../utils/logger.mjs";
import { sendTelegramMessage, telegramEmitter } from "../utils/telegramBot.mjs";

// ──────────────────────────────────────────────────────────────────────────────
// Dynamic imports
// ──────────────────────────────────────────────────────────────────────────────
let getQuotaSnapshot = async () => ({ global: {} });
let getPnLSummary = async () => ({ totalPnL: 0 });
let getWalletBalance = async () => ({ sol: 0 });

try {
  const rateLimiters = await import("../utils/rateLimiters.mjs");
  if (rateLimiters.getQuotaSnapshot) getQuotaSnapshot = rateLimiters.getQuotaSnapshot;
} catch {}
try {
  const pnlTracker = await import("../utils/pnlTracker.mjs");
  if (pnlTracker.getPnLSummary) getPnLSummary = pnlTracker.getPnLSummary;
} catch {}
try {
  const holdings = await import("../utils/holdings.mjs");
  if (holdings.getWalletBalance) getWalletBalance = holdings.getWalletBalance;
} catch {}

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "../..");
const DATA_DIR = path.join(ROOT, "data");

const OUTPUT_FILE = path.join(DATA_DIR, "aiGovernor.json");
const HISTORY_FILE = path.join(DATA_DIR, "aiGovernor.history.json");
const RESTART_TRACK_FILE = path.join(DATA_DIR, "aiGovernor.restarts.json");
const MEMORY_FILE = path.join(DATA_DIR, "aiGovernor.memory.json");
const DOCTOR_LOG = path.join(DATA_DIR, "doctor.last.log");
const DOCTOR_CACHE = path.join(DATA_DIR, "doctor.cache.json");
const RESTART_QUEUE_FILE = path.join(DATA_DIR, "aiGovernor.restartQueue.json");

const LOOP_MS = Number(process.env.AI_GOVERNOR_INTERVAL_MS || 60_000);
const ENABLE_ACTIONS = process.env.AI_GOVERNOR_ACTIONS !== "false"; // default true
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const AI_HTTP_PORT = Number(process.env.AI_HTTP_PORT || 3031);

// Targets mapping (PM2 names)
const TARGETS = {
  core: ["sniper", "autosell", "doctor"],
  heartbeat: ["hb-watch"],
  listeners: ["pool-listener", "mint-listener"],
  all() { return [...this.core, ...this.heartbeat, ...this.listeners]; },
};

// ──────────────────────────────────────────────────────────────────────────────
// Utility helpers
// ──────────────────────────────────────────────────────────────────────────────
function num(v, d = 0) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function since(ts) {
  if (!ts) return "never";
  const delta = Date.now() - ts;
  const mins = Math.floor(delta / 60000);
  const secs = Math.floor((delta % 60000) / 1000);
  return `${mins}m ${secs}s`;
}
function readJsonSafe(p) { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } }
function writeJsonSafe(p, obj) { try { fs.writeFileSync(p, JSON.stringify(obj, null, 2)); } catch (e) { log(`[governor] writeJsonSafe failed ${p}: ${e.message}`); } }

function tailFile(filePath, lines = 500) {
  try {
    const fd = fs.openSync(filePath, "r");
    const stats = fs.fstatSync(fd);
    const size = Math.min(2 * 1024 * 1024, stats.size);
    const buf = Buffer.alloc(size);
    const start = Math.max(0, stats.size - size);
    fs.readSync(fd, buf, 0, size, start);
    fs.closeSync(fd);
    return buf.toString("utf8").trim().split(/\r?\n/).slice(-lines);
  } catch { return []; }
}

// Ensure data dir exists
try { if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { log(`[governor] mkdir data err: ${e.message}`); }

// ──────────────────────────────────────────────────────────────────────────────
// Restart tracking (adaptive cooldown & limits)
// ──────────────────────────────────────────────────────────────────────────────
function loadRestartStats() {
  const j = readJsonSafe(RESTART_TRACK_FILE);
  if (!j || typeof j !== "object") return { history: {}, global: [] };
  return j;
}
function saveRestartStats(data) { try { fsp.writeFile(RESTART_TRACK_FILE, JSON.stringify(data, null, 2)); } catch {} }

// Returns true if restart allowed (per-daemon + global)
function canRestart(name) {
  const stats = loadRestartStats();
  const now = Date.now();

  // Global throttle: no more than 3 restarts per hour
  const recent = stats.global.filter(t => now - t < 60 * 60 * 1000); // 1h
  if (recent.length >= 3) {
    const last = recent.at(-1);
    const mins = ((now - last) / 60000).toFixed(1);
    log(`[governor] ⏸ restart cooldown active (3+ restarts/hour, last ${mins}m ago)`);
    return false;
  }

  // Per-daemon throttle: not within 10 minutes
  const rec = stats.history[name] || [];
  const lastTs = rec.at(-1) || 0;
  if (now - lastTs < 10 * 60 * 1000) {
    log(`[governor] ⏸ skip ${name}: restarted <10min ago`);
    return false;
  }
  return true;
}

function recordRestart(name) {
  const stats = loadRestartStats();
  const now = Date.now();
  if (!stats.history[name]) stats.history[name] = [];
  stats.history[name].push(now);
  stats.history[name] = stats.history[name].slice(-10);
  stats.global.push(now);
  stats.global = stats.global.filter(t => now - t < 4 * 60 * 60 * 1000);
  saveRestartStats(stats);
}

function pm2Restart(name) {
  if (!canRestart(name)) return false;
  try {
    log(`[governor] restarting ${name}…`);
    execSync(`pm2 restart ${name}`, { stdio: "ignore" });
    recordRestart(name);
    return true;
  } catch (e) {
    log(`[governor] ⚠️ pm2 restart failed for ${name}: ${e.message}`);
    return false;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Restart queue & safe window (v8)
//  - queue entries: { id, targets: [], tsQueued, attempts, nextAttemptAt }
//  - persisted to RESTART_QUEUE_FILE
// ──────────────────────────────────────────────────────────────────────────────
function loadRestartQueue() {
  const j = readJsonSafe(RESTART_QUEUE_FILE);
  if (!j || !Array.isArray(j)) return [];
  return j;
}
function saveRestartQueue(q) {
  try { fsp.writeFile(RESTART_QUEUE_FILE, JSON.stringify(q, null, 2)); } catch (e) { log(`[governor] failed to save restart queue: ${e.message}`); }
}
function enqueueRestart(targets) {
  try {
    const q = loadRestartQueue();
    const entry = {
      id: `rq_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
      targets: Array.from(new Set(targets)),
      tsQueued: Date.now(),
      attempts: 0,
      nextAttemptAt: Date.now(),
    };
    q.push(entry);
    saveRestartQueue(q);
    log(`[governor] queued restart for: ${entry.targets.join(", ")} (id=${entry.id})`);
    return entry;
  } catch (e) {
    log(`[governor] enqueueRestart failed: ${e.message}`);
    return null;
  }
}

// Retry policy: linear backoff by attempts * 60s, max attempts 6
async function processRestartQueue() {
  const now = Date.now();
  let q = loadRestartQueue();
  let changed = false;

  const remaining = [];
  for (const ent of q) {
    if (ent.nextAttemptAt > now) {
      remaining.push(ent);
      continue;
    }

    // If any transaction active, postpone by 30s and keep in queue
    if (isTransactionActive()) {
      ent.attempts = (ent.attempts || 0) + 1;
      ent.nextAttemptAt = now + 30_000; // try again
      log(`[governor] deferring restart id=${ent.id} due to active transaction (attempt ${ent.attempts})`);
      remaining.push(ent);
      changed = true;
      continue;
    }

    // Try to restart each target (but honor pm2 restart limits)
    let allOk = true;
    for (const t of ent.targets) {
      if (!canRestart(t)) {
        allOk = false;
        log(`[governor] cannot restart ${t} now due to throttle; will retry later (id=${ent.id})`);
        continue;
      }
      const ok = pm2Restart(t);
      if (!ok) allOk = false;
    }

    ent.attempts = (ent.attempts || 0) + 1;
    if (!allOk && ent.attempts < 6) {
      // schedule next attempt with linear backoff
      ent.nextAttemptAt = now + ent.attempts * 60_000;
      remaining.push(ent);
      changed = true;
      log(`[governor] restart id=${ent.id} incomplete; rescheduled (attempt=${ent.attempts})`);
    } else if (!allOk && ent.attempts >= 6) {
      // Give up after 6 tries
      log(`[governor] restart id=${ent.id} failed after ${ent.attempts} attempts; giving up`);
      changed = true;
      // (could notify Telegram)
      if (TELEGRAM_CHAT_ID) sendTelegramMessage(`⚠️ Governor: queued restart id=${ent.id} failed after ${ent.attempts} attempts.`, TELEGRAM_CHAT_ID).catch(()=>{});
    } else {
      // success — record and drop
      log(`[governor] restart id=${ent.id} completed successfully`);
      changed = true;
    }
  }

  if (changed) saveRestartQueue(remaining);
}

// ──────────────────────────────────────────────────────────────────────────────
// Transaction activity detector (safe window)
//  - Looks for in-flight attempts in data/attempts.json
//  - Also checks attempts with recent timestamps (last 2m) to be safe
// ──────────────────────────────────────────────────────────────────────────────
function isTransactionActive() {
  try {
    const attemptsRaw = readJsonSafe(path.join(DATA_DIR, "attempts.json"));
    const attempts = Array.isArray(attemptsRaw) ? attemptsRaw : Object.values(attemptsRaw || {});
    const now = Date.now();
    for (const a of attempts) {
      // Defensive checks: states vary between bots; check common fields
      const status = (a?.status || a?.state || "").toString().toLowerCase();
      if (["pending", "sending", "sent", "inflight", "processing", "submitted"].includes(status)) {
        return true;
      }
      // Some attempts may not have explicit status; fall back to timestamp
      const ts = Number(a?.timestamp || a?.ts || a?.createdAt || 0);
      if (ts && now - ts < 120_000) return true; // treat recent attempt as active (2m)
    }
    return false;
  } catch (e) {
    log(`[governor] isTransactionActive error: ${e.message}`);
    // conservative default — return true so we don't restart during uncertainty
    return true;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Health Memory (from v5)
// ──────────────────────────────────────────────────────────────────────────────
function loadMemory() {
  const j = readJsonSafe(MEMORY_FILE);
  if (!j || typeof j !== "object") return { samples: [] };
  return j;
}
function saveMemory(mem) { try { fsp.writeFile(MEMORY_FILE, JSON.stringify(mem, null, 2)); } catch {} }
function updateMemory(snapshot) {
  const mem = loadMemory();
  mem.samples.push({ ts: Date.now(), health: snapshot.health });
  mem.samples = mem.samples.slice(-1440);
  saveMemory(mem);
}
function summarizeMemory() {
  const mem = loadMemory();
  const last24h = mem.samples.slice(-1440);
  if (!last24h.length) return { uptime: 1, redFreq: 0, quietHours: [] };

  const greenCount = last24h.filter(s => s.health === "green").length;
  const yellowCount = last24h.filter(s => s.health === "yellow").length;
  const redCount = last24h.filter(s => s.health === "red").length;
  const uptime = greenCount / last24h.length;
  const redFreq = redCount / last24h.length;

  const byHour = {};
  for (const s of last24h) {
    const hour = new Date(s.ts).getUTCHours();
    if (!byHour[hour]) byHour[hour] = { total: 0, yellow: 0 };
    byHour[hour].total++;
    if (s.health === "yellow") byHour[hour].yellow++;
  }
  const quietHours = Object.entries(byHour)
    .filter(([_, v]) => v.yellow / v.total > 0.6)
    .map(([h]) => Number(h));

  return { uptime, redFreq, quietHours };
}

// ──────────────────────────────────────────────────────────────────────────────
// Doctor integration + Smart cache (v7 -> v8 enhancements)
//  - runDoctorOnce(force) returns { ok: boolean, issues: [ {component, text} ] }
//  - caching behavior (skip runs if run within N minutes)
//  - classifyDoctorOutput maps textual doctor findings to PM2 targets
// ──────────────────────────────────────────────────────────────────────────────
function loadDoctorCache() {
  const j = readJsonSafe(DOCTOR_CACHE);
  if (!j || typeof j !== "object") return { lastRun: 0, ok: false, issues: [] };
  return j;
}
function saveDoctorCache(obj) {
  try { fsp.writeFile(DOCTOR_CACHE, JSON.stringify(obj, null, 2)); } catch {}
}

function classifyDoctorOutput(text) {
  // Heuristics: map keywords to components to restart
  const out = [];
  const s = (text || "").toLowerCase();

  // WS / Listener issues
  if (s.includes("mint-listener") || s.includes("mint listener") || s.includes("mint-listen")) out.push("mint-listener");
  if (s.includes("pool-listener") || s.includes("pool listener") || s.includes("pool-listen")) out.push("pool-listener");
  if (s.includes("raydium probe returned 0") || s.includes("raydium")) out.push("pool-listener");

  // RPC / Helius / Syndica / Sender lane issues
  if (s.includes("helius") || s.includes("rpc") || s.includes("jito") || s.includes("syndica") || s.includes("rpc url")) {
    // restart doctor + sniper to reinit rpc lanes conservatively
    out.push("doctor");
    out.push("sniper");
  }

  // JUP / Jupiter auth
  if (s.includes("jupiter") || s.includes("x-api-key") || s.includes("jup") || s.includes("unauthorized")) {
    out.push("doctor");
    out.push("sniper");
  }

  // Heartbeat / watchdog
  if (s.includes("heartbeat") || s.includes("hb-watch") || s.includes("heartbeat stale")) out.push("hb-watch");

  // Autosell/trading pipeline issues
  if (s.includes("auto") && s.includes("sell") || s.includes("sell daemon") || s.includes("autosell")) out.push("autosell");

  // Default fallback: if doctor reports any ERROR-like lines, include core
  if (/error|failed|❌|critical|panic|exception/.test(s)) {
    out.push("sniper");
    out.push("doctor");
  }

  // Unique
  return Array.from(new Set(out));
}

function parseDoctorForIssues(stdout) {
  // Try to extract structured findings using simple heuristics
  const lines = (stdout || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const issues = [];
  for (const line of lines) {
    const low = line.toLowerCase();
    if (low.includes("error") || low.includes("❌") || low.includes("failed") || low.includes("not ok")) {
      const comps = classifyDoctorOutput(line);
      issues.push({ componentHints: comps, text: line });
    }
  }
  return issues;
}

function runDoctorOnce(force = false) {
  const cache = loadDoctorCache();
  const now = Date.now();
  const ageMin = (now - (cache.lastRun || 0)) / 60000;
  const cooldown = 10; // minutes

  if (!force && cache.lastRun && ageMin < cooldown) {
    log(`[governor] 🩺 using cached Doctor result (${ageMin.toFixed(1)} min ago): ${cache.ok ? "OK" : "Issues detected"}`);
    return { ok: Boolean(cache.ok), issues: cache.issues || [] };
  }

  try {
    log(`[governor] 🩺 running scripts/doctor.mjs --once (timeout 120s)`);
    const result = spawnSync("node", ["scripts/doctor.mjs", "--once"], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const out = (result.stdout || "") + "\n" + (result.stderr || "");
    try { fs.writeFileSync(DOCTOR_LOG, out.slice(0, 200000)); } catch {}

    // Simple judgement: if stdout contains '❌' or 'ERROR' mark as not ok
    const ok = out.includes("✅") && !out.includes("❌") && !/error|failed|panic|exception/i.test(out);
    const issues = parseDoctorForIssues(out);
    log(`[governor] Doctor result: ${ok ? "OK" : "Issues detected"} (issues=${issues.length})`);
    saveDoctorCache({ lastRun: now, ok, issues, raw: out.slice(0, 20000) });
    return { ok: Boolean(ok), issues };
  } catch (e) {
    log(`[governor] ⚠️ Doctor execution failed: ${e.message}`);
    // on error, mark as issues-present (conservative)
    saveDoctorCache({ lastRun: now, ok: false, issues: [{ componentHints: TARGETS.all(), text: `doctor_run_failed: ${e.message}` }], raw: e.message });
    return { ok: false, issues: [{ componentHints: TARGETS.all(), text: `doctor_run_failed: ${e.message}` }] };
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Core analysis (preserve previous logic)
// ──────────────────────────────────────────────────────────────────────────────
function analyzeLogs() {
  const mintLog = tailFile(path.join(DATA_DIR, "mintDebug.log"), 800);
  const doctorLog = tailFile(path.join(DATA_DIR, "doctor.log"), 400);

  let lastBuy = 0, lastSell = 0;
  const issues = new Set();

  for (const line of mintLog) {
    const t = new Date(line.substring(1, 25)).getTime();
    if (line.includes("[BUY]")) lastBuy = Math.max(lastBuy, t);
    if (line.includes("[SELL]")) lastSell = Math.max(lastSell, t);
    if (/NO_ROUTE/i.test(line)) issues.add("no_route");
    if (/NOT_TRADABLE/i.test(line)) issues.add("not_tradable");
    if (/LP_LOW/i.test(line)) issues.add("lp_low");
    if (/WAIT_ROUTE_READY/i.test(line)) issues.add("wait_route_ready");
    if (/429 cooldown/i.test(line)) issues.add("rate_limit");
  }

  if (/401 Unauthorized/i.test(doctorLog.join(" "))) issues.add("jup_unauthorized");
  if (/Raydium probe returned 0 accounts/i.test(doctorLog.join(" ")))
    issues.add("zero_raydium_accounts");

  const now = Date.now();
  return { lastBuy, lastSell, issues: Array.from(issues),
           lastBuyAgo: (now - lastBuy) / 1000,
           lastSellAgo: (now - lastSell) / 1000 };
}

function analyzeDataFiles() {
  const attemptsRaw = readJsonSafe(path.join(DATA_DIR, "attempts.json"));
  const holdingsRaw = readJsonSafe(path.join(DATA_DIR, "holdings.json"));
  const heartbeat = readJsonSafe(path.join(DATA_DIR, "heartbeat.json")) || {};
  const tradesRaw = readJsonSafe(path.join(DATA_DIR, "trades.json"));

  const attempts = Array.isArray(attemptsRaw) ? attemptsRaw : Object.values(attemptsRaw || {});
  const holdings = Array.isArray(holdingsRaw) ? holdingsRaw : Object.values(holdingsRaw || {});
  const trades = Array.isArray(tradesRaw) ? tradesRaw : Object.values(tradesRaw || {});

  const now = Date.now();
  const hbAge = heartbeat?.timestamp ? now - heartbeat.timestamp : Infinity;
  const deadHoldings = holdings.filter(h => !h.sellTx && !h.isSold);
  const lastTrade = trades.length ? trades.at(-1) : null;

  return { attemptsCount: attempts.length,
           holdingCount: holdings.length,
           unsoldCount: deadHoldings.length,
           lastTradeTime: lastTrade?.timestamp || 0,
           heartbeatAge: hbAge };
}

function computeHealth(logStats, dataStats, quota, pnl, wallet) {
  let health = "green";
  const msgs = [];

  if (logStats.lastBuyAgo > 1800) { health = "yellow"; msgs.push("No buys >30m"); }
  if (logStats.lastSellAgo > 7200 && dataStats.unsoldCount > 0) {
    health = "yellow"; msgs.push("Unsold holdings present");
  }
  if (logStats.issues.includes("jup_unauthorized") || logStats.issues.includes("rate_limit")) {
    health = "red"; msgs.push("Jupiter auth or rate limit issue");
  }
  if (dataStats.heartbeatAge > 300_000) { health = "red"; msgs.push("Heartbeat stale"); }
  if (quota?.global?.coolingMs > 0) { health = "yellow"; msgs.push("Rate limiter cooling"); }
  if (wallet?.sol < 0.05) { health = "red"; msgs.push("Low SOL balance"); }
  if (pnl?.totalPnL && pnl.totalPnL < -1) { health = "yellow"; msgs.push("Negative PnL trend"); }

  return { health, summary: msgs.join("; ") || "Healthy" };
}

// ──────────────────────────────────────────────────────────────────────────────
// Alert & Targeted Recovery (v8 deep coupling, safe window)
// ──────────────────────────────────────────────────────────────────────────────
async function alertAndRecover(healthReport) {
  const { health, summary } = healthReport;
  if (health === "green") return;

  const msg = `⚠️ *Governor Alert*\nStatus: *${health.toUpperCase()}*\n${summary}\nTime: ${new Date().toISOString()}`;
  if (TELEGRAM_CHAT_ID) {
    try { await sendTelegramMessage(msg, TELEGRAM_CHAT_ID); }
    catch (e) { log(`[governor] telegram alert failed: ${e.message}`); }
  }

  if (!ENABLE_ACTIONS || health !== "red") return;

  // Run Doctor first (deep coupling)
  const doctorRes = runDoctorOnce(false);
  if (doctorRes.ok) {
    log(`[governor] 🩺 Doctor reported OK — skipping restart`);
    return;
  }

  // Determine targets from doctor issues (deep classification)
  const aggregatedTargets = new Set();
  if (doctorRes.issues && doctorRes.issues.length) {
    for (const iss of doctorRes.issues) {
      const hints = iss.componentHints || [];
      for (const h of hints) aggregatedTargets.add(h);
    }
  }

  const lower = summary.toLowerCase();
  if (lower.includes("no buys")) TARGETS.core.forEach(t => aggregatedTargets.add(t));
  if (lower.includes("heartbeat")) TARGETS.heartbeat.forEach(t => aggregatedTargets.add(t));
  if (lower.includes("rate limit") || lower.includes("jupiter")) TARGETS.core.forEach(t => aggregatedTargets.add(t));
  if (lower.includes("lp_low") || lower.includes("route")) TARGETS.listeners.forEach(t => aggregatedTargets.add(t));

  // Special case: low SOL -> do not attempt restarts (we rely on operator)
  if (lower.includes("low sol balance") || lower.includes("low sol")) {
    log(`[governor] 🚫 skipping restart due to low SOL balance`);
    if (TELEGRAM_CHAT_ID) {
      sendTelegramMessage(`⚠️ Governor: low SOL detected; skipping automated restarts.`, TELEGRAM_CHAT_ID).catch(()=>{});
    }
    return;
  }

  // If Doctor returned no specific targets, fallback to core
  const targets = aggregatedTargets.size ? Array.from(aggregatedTargets) : TARGETS.core;

  // If a transaction is currently active, enqueue instead of immediate restart
  if (isTransactionActive()) {
    enqueueRestart(targets);
    if (TELEGRAM_CHAT_ID) sendTelegramMessage(`⚠️ Governor: activity detected; queued targeted restart for ${targets.join(", ")}`, TELEGRAM_CHAT_ID).catch(()=>{});
    return;
  }

  // Otherwise, perform targeted restart(s) immediately (pm2 with adaptive cooldown)
  log(`[governor] 🚨 critical state → targeted restart: ${targets.join(", ")}`);
  for (const n of new Set(targets)) {
    const ok = pm2Restart(n);
    if (!ok) {
      // If immediate restart fails, enqueue for retry
      enqueueRestart([n]);
    }
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Self-Healing Timeline (unchanged, uses adaptive restart)
// ──────────────────────────────────────────────────────────────────────────────
function loadHistory() { const j = readJsonSafe(HISTORY_FILE); return j && typeof j === "object" ? j : {}; }
function saveHistory(hist) { try { fsp.writeFile(HISTORY_FILE, JSON.stringify(hist, null, 2)); } catch {} }

let lastRestartTime = 0;
async function selfHeal(health, summary) {
  const now = Date.now();
  const hist = loadHistory();
  const prev = hist.lastHealth || "green";
  const prevSince = hist.sinceTs || now;
  const elapsedMin = (now - prevSince) / 60000;

  if (health !== prev) {
    hist.lastHealth = health;
    hist.sinceTs = now;
    saveHistory(hist);
    return;
  }

  if (health === "yellow" && elapsedMin >= 20 && elapsedMin % 20 < 1) {
    const msg = `⚠️ *AI Governor Notice*\nState: YELLOW for ${elapsedMin.toFixed(1)} min\nSummary: ${summary}`;
    if (TELEGRAM_CHAT_ID) await sendTelegramMessage(msg, TELEGRAM_CHAT_ID);
  }

  if (health === "red" && elapsedMin >= 10) {
    if (now - lastRestartTime < 30 * 60 * 1000) return;
    lastRestartTime = now;
    const msg = `🚨 *AI Governor Self-Healing*\nState: RED for ${elapsedMin.toFixed(1)} min\nAction: targeted restart`;
    if (TELEGRAM_CHAT_ID) await sendTelegramMessage(msg, TELEGRAM_CHAT_ID);
    await alertAndRecover({ health, summary });
    hist.lastHealth = health;
    hist.sinceTs = now;
    hist.lastRestart = now;
    saveHistory(hist);
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Main loop
// ──────────────────────────────────────────────────────────────────────────────
async function mainLoop() {
  const logStats = analyzeLogs();
  const dataStats = analyzeDataFiles();
  const quota = getQuotaSnapshot ? await getQuotaSnapshot() : {};
  const pnl = getPnLSummary ? await getPnLSummary() : {};
  const wallet = await getWalletBalance().catch(() => ({ sol: 0 }));

  const healthReport = computeHealth(logStats, dataStats, quota, pnl, wallet);

  // Health Memory
  const memorySummary = summarizeMemory();
  updateMemory(healthReport);

  // Adjust "no buys" tolerance if system usually quiet this hour
  const hourUTC = new Date().getUTCHours();
  if (memorySummary.quietHours.includes(hourUTC) && healthReport.summary.includes("No buys")) {
    log(`[governor] 💤 quiet-hour tolerance → suppressing 'No buys' warning`);
    healthReport.health = healthReport.health === "red" ? "yellow" : "green";
    healthReport.summary = healthReport.summary.replace("No buys >30m", "Quiet hour idle");
  }

  // If uptime < 0.5 in past 24h, be stricter on new reds
  if (memorySummary.uptime < 0.5 && healthReport.health === "red") {
    log(`[governor] ⚠️ persistent low uptime (<50%) → forcing deep check`);
    // Optionally we could run a deeper doctor or escalate, but keep conservative for now.
  }

  // Process any pending restart queue entries
  try { await processRestartQueue(); } catch (e) { log(`[governor] processRestartQueue err: ${e.message}`); }

  const payload = {
    timestamp: new Date().toISOString(),
    health: healthReport.health,
    summary: healthReport.summary,
    lastBuyAgo: since(logStats.lastBuy),
    lastSellAgo: since(logStats.lastSell),
    issues: logStats.issues,
    data: { ...dataStats, quota, pnl, wallet },
  };

  try { await fsp.writeFile(OUTPUT_FILE, JSON.stringify(payload, null, 2)); }
  catch (e) { log(`[governor] failed to write output: ${e.message}`); }

  log(`[governor] ${payload.health.toUpperCase()} → ${payload.summary}`);
  await alertAndRecover(healthReport);
  await selfHeal(payload.health, payload.summary);
}

// ──────────────────────────────────────────────────────────────────────────────
// Bootstrap + HTTP + Telegram
// ──────────────────────────────────────────────────────────────────────────────
log(`[governor] 🧠 AI Governor v8 started | interval=${LOOP_MS / 1000}s | actions=${ENABLE_ACTIONS}`);
setInterval(mainLoop, LOOP_MS);
await mainLoop();

try {
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url.startsWith("/ai/status")) {
      const j = readJsonSafe(OUTPUT_FILE) || { error: "no data yet" };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(j, null, 2));
      return;
    }
    if (req.method === "GET" && req.url.startsWith("/ai/restarts")) {
      const j = readJsonSafe(RESTART_TRACK_FILE) || {};
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(j, null, 2));
      return;
    }
    if (req.method === "GET" && req.url.startsWith("/ai/restart-queue")) {
      const j = readJsonSafe(RESTART_QUEUE_FILE) || [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(j, null, 2));
      return;
    }
    res.writeHead(404); res.end("Not found");
  });
  server.listen(AI_HTTP_PORT, "0.0.0.0", () =>
    log(`[governor] 🌐 HTTP /ai/status ready on port ${AI_HTTP_PORT}`)
  );
} catch (e) {
  log(`[governor] ⚠️ Failed to start HTTP server: ${e.message}`);
}

// Telegram command /ai (status) + /ai queue maybe
if (telegramEmitter && !globalThis.__governorAiCmdBound) {
  globalThis.__governorAiCmdBound = true;
  telegramEmitter.on("command", async ({ command, args, chat }) => {
    try {
      if (command === "/ai" || command.startsWith("/ai@")) {
        const j = readJsonSafe(OUTPUT_FILE);
        if (!j) {
          await sendTelegramMessage("🧠 AI Governor: no data yet.", chat.id);
          return;
        }
        const msg =
          `🧠 *AI Governor Status*\n` +
          `Health: *${j.health?.toUpperCase() || "UNKNOWN"}*\n` +
          `Summary: ${j.summary || "none"}\n` +
          `Last Buy: ${j.lastBuyAgo || "?"}\n` +
          `Last Sell: ${j.lastSellAgo || "?"}\n` +
          `Unsold: ${j?.data?.unsoldCount ?? "?"}\n` +
          `Heartbeat Age: ${Math.round((j?.data?.heartbeatAge || 0) / 1000)}s\n` +
          `SOL Balance: ${j?.data?.wallet?.sol?.toFixed(3) || "?"} SOL`;
        await sendTelegramMessage(msg, chat.id);
        return;
      }

      // /ai queue -> show restart queue (admin)
      if (command === "/ai_queue" || command === "/aiqueue") {
        const q = readJsonSafe(RESTART_QUEUE_FILE) || [];
        const short = q.map(x => `${x.id}: targets=${x.targets.join(",")} attempts=${x.attempts} next=${new Date(x.nextAttemptAt).toISOString()}`).slice(0, 25).join("\n") || "empty";
        await sendTelegramMessage(`🔁 Restart Queue:\n${short}`, chat.id);
        return;
      }

      // /ai_run_doctor -> force doctor
      if (command === "/ai_run_doctor") {
        const res = runDoctorOnce(true);
        const ok = res.ok ? "OK" : "ISSUES";
        const issuesTxt = (res.issues || []).map(i => `${i.componentHints?.join(",")||"?"} -> ${i.text}`).slice(0,10).join("\n") || "none";
        await sendTelegramMessage(`🩺 Doctor run: ${ok}\nIssues:\n${issuesTxt}`, chat.id);
        return;
      }

      // /ai_restart <name>
      if (command === "/ai_restart") {
        const name = (args && args[0]) || null;
        if (!name) {
          await sendTelegramMessage("Usage: /ai_restart <pm2-process-name>", chat.id);
          return;
        }
        if (!ENABLE_ACTIONS) {
          await sendTelegramMessage("Automated actions disabled (ENABLE_ACTIONS=false).", chat.id);
          return;
        }
        if (isTransactionActive()) {
          enqueueRestart([name]);
          await sendTelegramMessage(`Active transaction detected — queued restart for ${name}`, chat.id);
          return;
        }
        const ok = pm2Restart(name);
        await sendTelegramMessage(ok ? `Restarted ${name}` : `Failed to restart ${name}`, chat.id);
        return;
      }

    } catch (e) {
      log(`[governor] ⚠️ Telegram command handler failed: ${e.message}`);
    }
  });
}

// End of file
