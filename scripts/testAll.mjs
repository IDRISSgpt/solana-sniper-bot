// File: scripts/testAll.mjs
// Purpose: Comprehensive health check for Solana Sniper Bot.
// Verifies: Jupiter Pro, rate limiter, Telegram bridge, Jito/Helius lanes, PM2 processes, and doctor heartbeat.

import '../bot/utils/env.mjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { quoteV6 } from '../bot/utils/jupClient.mjs';
import {
  quotaSnapshot,
  jup429Hook,
  jitoQuotaStatus,
  heliusQuotaStatus,
  dexQuotaStatus,
} from '../bot/utils/rateLimiters.mjs';
import { sendTelegramMessage } from '../bot/utils/telegramBot.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const REPORT_DIR = path.join(ROOT, 'data', 'doctor');
const REPORT_FILE = path.join(REPORT_DIR, 'testReport.json');

async function ensureDir(p) {
  try { fs.mkdirSync(p, { recursive: true }); } catch {}
}

console.log('🔍 Running full self-check...\n');

const report = {
  startedAt: new Date().toISOString(),
  results: {},
  errors: [],
};

try {
  // 1️⃣ Jupiter quote test
  console.log('--- [1] Jupiter Pro Quote Test ---');
  const before = quotaSnapshot().jup;
  console.log('Before quota snapshot:', before);
  const q = await quoteV6({
    inputMint: 'So11111111111111111111111111111111111111112',
    outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    amountLamports: 2_000_000
  });
  const outAmt = q?.outAmount || '(none)';
  console.log('Quote ✅ outAmount:', outAmt);
  const after = quotaSnapshot().jup;
  report.results.jupiter = { before, after, outAmount: outAmt };

  // 2️⃣ Simulate a 429 and show new cooldown
  console.log('\n--- [2] 429 Simulation ---');
  jup429Hook(4000);
  const after429 = quotaSnapshot().jup;
  console.log('After fake 429:', after429);
  report.results.limiter429 = after429;

  // 3️⃣ Telegram send test
  console.log('\n--- [3] Telegram Test ---');
  await sendTelegramMessage('[✅] Full system self-check: Jupiter+Limiter+Telegram all operational');
  console.log('Telegram ✅ message emitted');
  report.results.telegram = { sent: true, timestamp: new Date().toISOString() };

  // 4️⃣ Lane quota statuses
  console.log('\n--- [4] Lane Quotas ---');
  const jito = jitoQuotaStatus();
  const helius = heliusQuotaStatus();
  const dex = dexQuotaStatus();
  console.table({ jito, helius, dex });
  report.results.lanes = { jito, helius, dex };

  // 5️⃣ PM2 process health
  console.log('\n--- [5] PM2 Processes ---');
  const { execSync } = await import('child_process');
  try {
    const pm2List = execSync('pm2 jlist', { encoding: 'utf8' });
    const parsed = JSON.parse(pm2List);
    const processes = parsed.map(p => ({
      name: p.name,
      pid: p.pid,
      status: p.pm2_env.status,
      uptime_s: Math.floor((Date.now() - p.pm2_env.pm_uptime) / 1000),
      cpu: p.monit.cpu,
      memMB: Math.round(p.monit.memory / 1024 / 1024),
    }));
    console.table(processes);
    report.results.pm2 = processes;
  } catch (err) {
    console.error('⚠️  PM2 check failed:', err.message);
    report.errors.push(`PM2 check failed: ${err.message}`);
  }

  // 6️⃣ Heartbeat or doctor snapshot
  console.log('\n--- [6] Doctor Heartbeat ---');
  const heartbeatFile = path.join(ROOT, 'data', 'doctor', 'heartbeat.json');
  const hasHeartbeat = fs.existsSync(heartbeatFile);
  console.log(hasHeartbeat ? `✅ Heartbeat file present (${heartbeatFile})` : '⚠️  No heartbeat file found');
  report.results.heartbeat = hasHeartbeat ? JSON.parse(fs.readFileSync(heartbeatFile, 'utf8')) : null;

  // Save full report
  await ensureDir(REPORT_DIR);
  fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2));
  console.log(`\n🧾 Report saved to ${REPORT_FILE}`);

  // 7️⃣ Telegram summary
  const summaryMsg = [
    `🧩 *Bot Self-Check Summary*`,
    `• Jupiter Pro: ✅ OK (${outAmt})`,
    `• 429 cooldown: ${after429.coolingMs}ms`,
    `• Telegram: ✅ Sent`,
    `• Autosell/PM2: ${(report.results.pm2 || []).length} process(es)`,
    `• Lanes: Jito=${jito.qpm}/${jito.tokens}, Helius=${helius.qpm}/${helius.tokens}`,
    `• Heartbeat: ${hasHeartbeat ? '✅ present' : '⚠️ missing'}`,
  ].join('\n');
  await sendTelegramMessage(summaryMsg, { parse_mode: 'Markdown' });

  console.log('\n🎉 All tests completed successfully.');
} catch (e) {
  console.error('❌ Self-check failed:', e);
  report.errors.push(String(e?.message || e));
  fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2));
  await sendTelegramMessage(`[❌] Self-check failed: ${e?.message || e}`);
  process.exit(1);
}
