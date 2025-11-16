// ──────────────────────────────────────────────────────────────────────────────
// File: bot/daemons/aiGovernor.mjs
// Purpose: Self-healing background daemon
//
// ✅ Periodic cleanup (cache/log/temp)
// ✅ Auto-flush PM2 logs
// ✅ Heartbeat monitor — restarts stale daemons
// ✅ Logs actions to data/doctor/cleaner.log
// ✅ Respects .env knobs (intervals, limits)
//
// ──────────────────────────────────────────────────────────────────────────────

import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import dotenv from "dotenv";
dotenv.config();

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const DATA_DIR = path.join(ROOT, "data");
const DOCTOR_DIR = path.join(DATA_DIR, "doctor");
const LOG_FILE = path.join(DOCTOR_DIR, "cleaner.log");

const ENABLED = process.env.CLEANER_ENABLED !== "false";
const INTERVAL_MIN = Number(process.env.CLEANER_INTERVAL_MINUTES) || 45;
const LOG_MAX_MB = Number(process.env.CLEANER_LOG_MAX_MB) || 10;
const HEARTBEAT_MAX_MIN = Number(process.env.CLEANER_HEARTBEAT_MAX_MIN) || 10;
const HEARTBEAT_TARGETS = (process.env.CLEANER_HEARTBEAT_TARGETS ||
  "governor,autosell,doctor").split(",");

if (!fs.existsSync(DOCTOR_DIR)) fs.mkdirSync(DOCTOR_DIR, { recursive: true });

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  fs.appendFileSync(LOG_FILE, line);
  console.log(`[cleaner] ${msg}`);
}

async function fileSizeMB(file) {
  try {
    const s = await fsp.stat(file);
    return s.size / 1024 / 1024;
  } catch {
    return 0;
  }
}

async function truncateIfTooLarge(file, maxMB = LOG_MAX_MB) {
  try {
    const size = await fileSizeMB(file);
    if (size > maxMB) {
      await fsp.truncate(file, 0);
      log(`🪣 truncated ${path.basename(file)} (${size.toFixed(1)} MB > ${maxMB} MB)`);
    }
  } catch {}
}

async function safeDelete(file) {
  try {
    await fsp.unlink(file);
    log(`🧹 deleted ${path.basename(file)}`);
  } catch (e) {
    if (e.code !== "ENOENT") log(`⚠️ delete fail ${file}: ${e.message}`);
  }
}

async function cleanDataDir() {
  const start = Date.now();
  let removed = 0;
  try {
    const targets = [
      "debug-429.log",
      "req-meter.json",
      "quoteCache.json",
      "priceCache.json",
    ];
    for (const t of targets) {
      const file = path.join(DATA_DIR, t);
      if (fs.existsSync(file)) {
        await safeDelete(file);
        removed++;
      }
    }

    const files = await fsp.readdir(DATA_DIR);
    for (const f of files) {
      if (f.startsWith("heartbeat-")) {
        await safeDelete(path.join(DATA_DIR, f));
        removed++;
      }
    }

    const now = Date.now();
    const docs = await fsp.readdir(DOCTOR_DIR);
    for (const f of docs) {
      const file = path.join(DOCTOR_DIR, f);
      const st = await fsp.stat(file);
      if (now - st.mtimeMs > 24 * 60 * 60 * 1000) {
        await safeDelete(file);
        removed++;
      }
    }

    await truncateIfTooLarge(LOG_FILE, LOG_MAX_MB);
  } catch (e) {
    log(`❌ cleaner error: ${e.message}`);
  }
  const sec = ((Date.now() - start) / 1000).toFixed(1);
  log(`✅ cleanup done — removed ${removed} files in ${sec}s`);
}

async function flushPm2Logs() {
  try {
    const { exec } = await import("child_process");
    exec("pm2 flush", (err) => {
      if (err) log(`⚠️ pm2 flush failed: ${err.message}`);
      else log("🪵 pm2 logs flushed");
    });
  } catch (e) {
    log(`⚠️ pm2 flush error: ${e.message}`);
  }
}

// ────────────────────────────────────────────
// 🩺 Heartbeat Monitor
// ────────────────────────────────────────────
async function checkHeartbeats() {
  try {
    const now = Date.now();
    const maxAge = HEARTBEAT_MAX_MIN * 60 * 1000;
    const hbFiles = (await fsp.readdir(DATA_DIR)).filter((f) =>
      f.startsWith("heartbeat-")
    );
    for (const f of hbFiles) {
      const fp = path.join(DATA_DIR, f);
      const st = await fsp.stat(fp);
      const age = now - st.mtimeMs;
      if (age > maxAge) {
        const daemon = f.replace("heartbeat-", "").replace(".json", "");
        if (HEARTBEAT_TARGETS.includes(daemon)) {
          log(`💀 heartbeat stale for [${daemon}] (${(age / 60000).toFixed(1)}m) → restarting`);
          const { exec } = await import("child_process");
          exec(`pm2 restart ${daemon}`, (err) => {
            if (err) log(`⚠️ restart failed for ${daemon}: ${err.message}`);
            else log(`🔁 restarted ${daemon}`);
          });
        }
      }
    }
  } catch (e) {
    log(`⚠️ heartbeat check error: ${e.message}`);
  }
}

// ────────────────────────────────────────────
// 🪄 Main Loop
// ────────────────────────────────────────────
async function loop() {
  if (!ENABLED) {
    log("🚫 cleaner disabled (CLEANER_ENABLED=false)");
    return;
  }

  log(
    `🧼 cleaner started (interval=${INTERVAL_MIN}m, logMax=${LOG_MAX_MB}MB, heartbeat=${HEARTBEAT_MAX_MIN}m)`
  );

  await cleanDataDir();
  await flushPm2Logs();
  await checkHeartbeats();

  setInterval(async () => {
    await cleanDataDir();
    await flushPm2Logs();
    await checkHeartbeats();
  }, INTERVAL_MIN * 60 * 1000);
}

loop().catch((e) => log(`❌ cleaner crashed: ${e.message}`));
