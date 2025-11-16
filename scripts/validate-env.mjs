// ─────────────────────────────────────────────────────────────────────────────
// File: scripts/validate-env.mjs
// Purpose: Confirm that adaptive rate-limiter and multi-key configs are loaded
// properly by PM2 processes.  Run after updating `.env` and ecosystem.config.cjs`.
// Usage: node -r dotenv/config scripts/validate-env.mjs
// ─────────────────────────────────────────────────────────────────────────────
import dotenv from "dotenv";
import path from "path";
import fs from "fs";

dotenv.config();

const summary = {
  NODE_ENV: process.env.NODE_ENV || "(unset)",
  RATE_LIMITER_MODE: process.env.RATE_LIMITER_MODE,
  RL_DECAY_FACTOR: process.env.RL_DECAY_FACTOR,
  RL_DECAY_FLOOR_PCT: process.env.RL_DECAY_FLOOR_PCT,
  RL_RECOVERY_MS: process.env.RL_RECOVERY_MS,
  RL_TELEMETRY_MS: process.env.RL_TELEMETRY_MS,
  DEBUG_429: process.env.DEBUG_429,
  JUP_TIER: process.env.JUP_TIER,
  JUP_PRO_QPM: process.env.JUP_PRO_QPM,
  JUP_ULTRA_QPM: process.env.JUP_ULTRA_QPM,
  HELIUS_QPM: process.env.HELIUS_QPM,
  DS_QPM: process.env.DS_QPM,
  JITO_QPM: process.env.JITO_QPM,
  HTTP_COOLDOWN_JUP_MS: process.env.HTTP_COOLDOWN_JUP_MS,
  HTTP_COOLDOWN_HELIUS_MS: process.env.HTTP_COOLDOWN_HELIUS_MS,
  GLOBAL_QPM: process.env.GLOBAL_QPM,
  GLOBAL_MAX_CONCURRENCY: process.env.GLOBAL_MAX_CONCURRENCY,
};

// Parse multi-key envs safely
function parseKeys(name) {
  const val = process.env[name];
  if (!val) return [];
  try {
    return JSON.parse(val);
  } catch {
    return String(val)
      .split(/[;,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
}

summary.HELIUS_API_KEYS = parseKeys("HELIUS_API_KEYS");
summary.SYNDICA_API_KEYS = parseKeys("SYNDICA_API_KEYS");
summary.JUP_API_KEYS = parseKeys("JUP_API_KEYS");

// Print summary
console.log("\n🧩 ENV VALIDATION SUMMARY\n──────────────────────────────");
for (const [k, v] of Object.entries(summary)) {
  if (Array.isArray(v)) {
    console.log(`${k}: ${v.length} key(s) → ${v.map((x) => x.slice(0, 6) + "...").join(", ")}`);
  } else {
    console.log(`${k}: ${v}`);
  }
}

// Sanity checks
console.log("\n✅ SANITY CHECKS\n──────────────────────────────");
const checks = [
  ["RATE_LIMITER_MODE", "adaptive"],
  ["JUP_PRO_QPM", "480"],
  ["JUP_ULTRA_QPM", "900"],
  ["HELIUS_QPM", "180"],
  ["DS_QPM", "30"],
  ["RL_DECAY_FACTOR", "0.75"],
];

let pass = 0;
for (const [key, expect] of checks) {
  if (String(summary[key]) === expect) {
    console.log(`✔ ${key} = ${expect}`);
    pass++;
  } else {
    console.log(`⚠ ${key} = ${summary[key]} (expected ${expect})`);
  }
}

console.log(`\nResult: ${pass}/${checks.length} core checks OK`);
console.log("──────────────────────────────\n");

// Optional: confirm data folder exists
const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
if (!fs.existsSync(dataDir)) {
  console.log(`⚠ Data directory missing: ${dataDir}`);
} else {
  console.log(`📁 Data directory OK: ${dataDir}`);
}
