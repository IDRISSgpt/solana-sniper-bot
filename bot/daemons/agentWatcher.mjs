// File: bot/daemons/agentWatcher.mjs
// Mode 1 Hybrid GPT Agent Log Debugger (fixed)
// Watches PM2 logs → detects skip/failure patterns → classifies locally → optionally escalates to an LLM
// Safe read-only. Does NOT modify bot behavior.
// Key fixes:
//  - removed duplicate declarations
//  - ensure agent data dir exists and stats.json is initialized
//  - single, correct stats increment/update
//  - clearer startup messages and guard for pm2 / tail fallback
//  - robust LLM disabled behavior (local-only mode prints recommendations)

import dotenv from "dotenv";
dotenv.config();

import { spawn } from "child_process";
import readline from "readline";

import fs from "fs";
import os from "os";
import path from "path";

const PROJECT_ROOT = path.resolve(process.cwd());
const readFile = (p) => fs.readFileSync(path.join(PROJECT_ROOT, p), "utf8");

// -----------------------------
// Agent data directories & files
// -----------------------------
const AGENT_DIR = path.resolve(PROJECT_ROOT, "data", "agent");
try { fs.mkdirSync(AGENT_DIR, { recursive: true }); } catch (e) { /* ignore */ }

const OUT_LOG = path.join(AGENT_DIR, "agent_out.log");
const STATS_FILE = path.join(AGENT_DIR, "stats.json");

// small helper to append to agent_out.log with timestamp
function outLog(msg) {
  const line = `[${(new Date()).toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(OUT_LOG, line);
  } catch (err) {
    // if writing fails, still print to console
    console.error("[agentWatcher] failed writing out log:", String(err).slice(0,200));
  }
  // also mirror to console for interactive debugging
  console.log(line.trim());
}

// Ensure stats file exists (initialize if missing)
function ensureStatsFile() {
  try {
    if (!fs.existsSync(STATS_FILE)) {
      const initial = { counts: {}, lastEvents: [] };
      fs.writeFileSync(STATS_FILE, JSON.stringify(initial, null, 2));
      outLog(`[agentWatcher] Created initial stats file at ${STATS_FILE}`);
    }
  } catch (err) {
    outLog(`[agentWatcher] Failed to create stats file: ${String(err).slice(0,200)}`);
  }
}
ensureStatsFile();

// -----------------------------
// Watchlist loader
// -----------------------------
const WATCHLIST_PATHS = [
  path.resolve(PROJECT_ROOT, "data", "agent", "watchlist.json"),
  path.resolve(PROJECT_ROOT, "bot", "agent", "config", "watchlist.json"),
  path.resolve(PROJECT_ROOT, "bot", "agent", "watchlist.json")
];

let WATCHLIST = { mode: "autodetect", track: [], meta: {} };

function tryLoadWatchlist() {
  for (const p of WATCHLIST_PATHS) {
    try {
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          WATCHLIST = parsed;
          outLog(`[agentWatcher] Loaded watchlist from ${p}`);
          if (!Array.isArray(WATCHLIST.track)) WATCHLIST.track = [];
          if (!WATCHLIST.meta) WATCHLIST.meta = {};
          return true;
        }
      }
    } catch (err) {
      outLog(`[agentWatcher] watchlist parse error for ${p}: ${String(err).slice(0,200)}`);
    }
  }
  outLog("[agentWatcher] No watchlist found in known paths; continuing in log-only mode.");
  return false;
}
tryLoadWatchlist();

// expose for debugging / external interactive use
globalThis.AGENT_WATCHLIST = WATCHLIST;
globalThis.AGENT_READ = readFile;

// -----------------------------
// ENV / CLI toggles
// -----------------------------
const API_KEY = process.env.GPT_AGENT_KEY || null; // do not exit if missing
const FORCE_LOCAL_ONLY = Boolean(process.env.GPT_AGENT_LOCAL_ONLY === "1");
const MINI_MODEL = process.env.GPT_AGENT_MODEL_MINI || "gpt-4o-mini";
const FULL_MODEL = process.env.GPT_AGENT_MODEL_FULL || "gpt-4o";
const MAX_DAILY_COST = parseFloat(process.env.GPT_AGENT_MAX_DAILY_COST_USD || "1.00");

let dailySpendEstimateUSD = 0;
let LLM_ENABLED = !!API_KEY && !FORCE_LOCAL_ONLY;

outLog(`[agentWatcher] Starting. LLM_ENABLED=${LLM_ENABLED} GPT_AGENT_KEY_PRESENT=${!!API_KEY} LOCAL_ONLY=${FORCE_LOCAL_ONLY}`);

// -----------------------------
// Small utils
// -----------------------------
function safeJSON(s) {
  try { return JSON.parse(s); } catch(e) { return null; }
}
function safeNow() { return Date.now(); }

// -----------------------------
// LLM call (guarded & debounced)
// -----------------------------
async function callLLM(model, content) {
  if (!LLM_ENABLED) {
    outLog("[agentWatcher] callLLM skipped: LLM_DISABLED or no API key.");
    return null;
  }

  const allowedModels = [MINI_MODEL, FULL_MODEL, "gpt-4o", "gpt-4o-mini", "gpt-4"];
  if (!allowedModels.includes(model)) {
    outLog(`[agentWatcher] warning: model ${model} not in local whitelist; using ${FULL_MODEL}`);
    model = FULL_MODEL;
  }

  try {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: content,
        max_tokens: 700
      })
    });

    const json = await res.json();
    if (json?.error) {
      outLog(`[agentWatcher] LLM error: ${JSON.stringify(json.error).slice(0,300)}`);
      return null;
    }
    const text = json?.choices?.[0]?.message?.content?.trim() || null;
    return text;
  } catch (err) {
    outLog(`[agentWatcher] callLLM fetch error: ${String(err).slice(0,300)}`);
    return null;
  }
}

// -----------------------------
// Pattern classifier (fast)
// -----------------------------
function classify(line) {
  const patterns = [
    ["WAIT_ROUTE_READY", /WAIT_ROUTE_READY/i],
    ["WAIT_ROUTE_READY_MAX", /WAIT_ROUTE_READY_MAX/i],
    ["LP_GATE", /lp.*(low|below|gate|min|delta)/i],
    ["MINT_GATE", /(score.*below|min score|ai gate|mintGate)/i],
    ["SELLABILITY", /(sellability|no route|route=null|not sellable|outAmount=0|outAmount":0)/i],
    ["RATE_LIMIT", /(429|cooldown|rate limit|throttle|Too Many Requests)/i],
    ["RAW_FAIL", /(raydium|meteora|fallback|init account|swap failed|raw swap failed)/i],
    ["JUP_FAIL", /(jupiter|quote.*error|swap.*error|jup.*error)/i],
    ["WS_SKIP", /(^|\s)(skip|skipping|skipped)(\s|$)/i]
  ];

  for (const [type, regex] of patterns) {
    if (regex.test(line)) return type;
  }
  return null;
}

const explanationCache = new Map();
const lastCallTs = new Map(); // eventType -> timestamp (ms)
const DEBOUNCE_MS = parseInt(process.env.GPT_AGENT_DEBOUNCE_MS || "60000", 10); // default 60s

async function explain(eventType, context) {
  // show cached quickly
  if (explanationCache.has(eventType)) {
    const cached = explanationCache.get(eventType);
    outLog(`[AGENT-CACHED ${eventType}]\n${cached}`);
    return;
  }

  // throttle calls per event type
  const now = safeNow();
  const last = lastCallTs.get(eventType) || 0;
  if (now - last < DEBOUNCE_MS) {
    outLog(`[agentWatcher] skipping LLM explain for ${eventType} due to debounce (${now-last}ms < ${DEBOUNCE_MS}ms)`);
    return;
  }
  lastCallTs.set(eventType, now);

  const model = dailySpendEstimateUSD >= MAX_DAILY_COST ? MINI_MODEL : FULL_MODEL;

  const system = `
You are a Solana sniper bot debugging agent.
When given logs:
1) Identify the gating condition or failure cause.
2) Point to the file + function likely responsible (best effort).
3) Suggest which threshold or check to inspect.
4) Do NOT propose code changes unless asked.
Output format:
Cause:
File:
Function:
Condition:
Recommendation:
`.trim();

  const userMessage = `Event: ${eventType}\nLogs:\n${context}`;

  if (!LLM_ENABLED) {
    outLog(`[agentWatcher] LLM disabled — producing local classification summary for ${eventType}`);
    const localSummary = [
      `Cause: ${eventType}`,
      `File: Likely in bot/utils/ or bot/trading modules (check autoBuyREST.mjs, autoSellREST.mjs, venueRouter.mjs, jupiterV6.mjs)`,
      `Function: search for log marker text in repo (grep -R "${eventType}" bot || true)`,
      `Condition: See recent log snippet (agent watcher)`,
      `Recommendation: Enable LLM by setting GPT_AGENT_KEY or run with LOCAL_ONLY=1 to keep local mode.`
    ].join("\n");
    explanationCache.set(eventType, localSummary);
    outLog("\n[AGENT-LOCAL]\n" + localSummary + "\n");
    return;
  }

  const response = await callLLM(model, [
    { role: "system", content: system },
    { role: "user", content: userMessage }
  ]);

  if (response) {
    explanationCache.set(eventType, response);
    dailySpendEstimateUSD += model === FULL_MODEL ? 0.01 : 0.002;
    outLog("\n────────────────────────────────────────\n[AGENT-LLM]\n" + response + "\n────────────────────────────────────────\n");
  } else {
    outLog(`[agentWatcher] No LLM response for ${eventType} (see above)`);
  }
}

// -----------------------------
// Log stream setup
// -----------------------------
const PM2_PROCESSES = (process.env.AGENT_PM2_PROCESSES || "sniper,autosell,mint-listener").split(",").map(s => s.trim()).filter(Boolean);

function spawnPm2Logs() {
  try {
    const args = ["logs", ...PM2_PROCESSES, "--raw", "--lines", "0"];
    outLog(`[agentWatcher] spawning pm2 ${args.join(" ")}`);
    const child = spawn("pm2", args, { env: process.env });
    return child;
  } catch (err) {
    outLog(`[agentWatcher] spawn pm2 failed: ${String(err).slice(0,200)}`);
    return null;
  }
}

function tryFallbackTail() {
  const pm2logsDir = path.join(os.homedir(), ".pm2", "logs");
  if (!fs.existsSync(pm2logsDir)) {
    outLog(`[agentWatcher] fallback: no ~/.pm2/logs directory found at ${pm2logsDir}`);
    return null;
  }

  const candidates = fs.readdirSync(pm2logsDir)
    .filter(n => PM2_PROCESSES.some(proc => n.includes(proc)))
    .map(n => path.join(pm2logsDir, n));

  if (!candidates.length) {
    outLog(`[agentWatcher] fallback: no matching pm2 log files found in ${pm2logsDir} for ${PM2_PROCESSES.join(",")}`);
    return null;
  }

  try {
    outLog(`[agentWatcher] fallback tailing files: ${candidates.join(", ")}`);
    const child = spawn("tail", ["-n", "200", "-f", ...candidates]);
    return child;
  } catch (err) {
    outLog(`[agentWatcher] fallback tail spawn failed: ${String(err).slice(0,200)}`);
    return null;
  }
}

let pm2Child = spawnPm2Logs();
if (!pm2Child) {
  pm2Child = tryFallbackTail();
  if (!pm2Child) {
    outLog("[agentWatcher] ERROR: unable to spawn pm2 logs or fallback tail. Exiting agent watcher.");
    // graceful exit to avoid crashing other systems
    process.exit(1);
  }
}

const rl = readline.createInterface({ input: pm2Child.stdout });

outLog("[agentWatcher] Running (Mode 1 Hybrid)…");

if (WATCHLIST && Array.isArray(WATCHLIST.track)) {
  outLog(`[agentWatcher] Watchlist mode: ${WATCHLIST.mode || "autodetect"}`);
  outLog(`[agentWatcher] Watchlist tracks: ${WATCHLIST.track.length} mint(s)`);
  if (WATCHLIST.track.length) {
    const preview = WATCHLIST.track.slice(0,10).join(", ");
    outLog(`[agentWatcher] Watchlist preview: ${preview}`);
  }
}

// Keep rolling log window
let buf = [];

// ─────────────────────────────────────────────
// Stats collector (event frequency + recent events)
// ─────────────────────────────────────────────
const stats = {
  counts: {},
  lastEvents: []
};

function writeStats() {
  try {
    fs.writeFileSync(STATS_FILE, JSON.stringify(stats, null, 2));
  } catch (err) {
    outLog(`[agentWatcher] Failed writing stats: ${String(err).slice(0,200)}`);
  }
}

rl.on("line", async (line) => {
  try {
    if (!line || !String(line).trim()) return;
    buf.push(line);
    if (buf.length > 60) buf.shift();

    const event = classify(line);
    if (!event) {
      return;
    }

    const context = buf.slice(-20).join("\n");

    // watchlist hits
    if (WATCHLIST && Array.isArray(WATCHLIST.track) && WATCHLIST.track.length) {
      for (const mint of WATCHLIST.track) {
        if (line.includes(mint)) {
          outLog(`[agentWatcher] watchlist-hit ${mint} -> elevating context for ${event}`);
        }
      }
    }

    // single update to stats (avoid double increments)
    outLog(`[agentWatcher] classified event=${event} -> snippet="${String(line).slice(0,200)}"`);
    stats.counts[event] = (stats.counts[event] || 0) + 1;
    stats.lastEvents.push({ event, timestamp: Date.now(), line });
    if (stats.lastEvents.length > 200) stats.lastEvents.shift();
    writeStats();

    // Explain event (LLM or local)
    await explain(event, context);

  } catch (err) {
    outLog(`[agentWatcher] runtime error in line handler: ${String(err).slice(0,200)}`);
  }
});

pm2Child.stderr?.on("data", d => {
  outLog("[agentWatcher] child stderr: " + String(d).slice(0,500));
});

pm2Child.on("error", (err) => {
  outLog("[agentWatcher] child process error: " + String(err).slice(0,300));
});

// Graceful shutdown
process.on("SIGTERM", () => {
  outLog("[agentWatcher] SIGTERM received - shutting down");
  try { pm2Child.kill(); } catch (e) {}
  process.exit(0);
});

process.on("SIGINT", () => {
  outLog("[agentWatcher] SIGINT received - shutting down");
  try { pm2Child.kill(); } catch (e) {}
  process.exit(0);
});

// end of file
