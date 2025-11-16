// File: scripts/healthCheck.mjs
import fs from 'fs';
import { exec } from 'child_process';
import dotenv from 'dotenv';
// import '../bot/utils/telegramBot.mjs'; // Optional: register global.sendTelegramMessage

dotenv.config();

const HEARTBEAT_PATH = './data/heartbeat.txt'; // ✅ match mintListener
const MAX_AGE_MINUTES = 5;

// ✅ Helper to check last heartbeat
function isBotHealthy() {
  if (!fs.existsSync(HEARTBEAT_PATH)) {
    console.log('[HealthCheck] ⚠️ No heartbeat file found.');
    return false;
  }

  const raw = fs.readFileSync(HEARTBEAT_PATH, 'utf8').trim();
  const lastPing = new Date(parseInt(raw));

  if (isNaN(lastPing)) {
    console.log('[HealthCheck] ⚠️ Invalid heartbeat timestamp format.');
    return false;
  }

  const now = new Date();
  const diffMs = now - lastPing;
  const diffMin = diffMs / (1000 * 60);

  return diffMin <= MAX_AGE_MINUTES;
}

// ✅ Trigger restart and Telegram alert
function restartBot() {
  console.log('[HealthCheck] 💀 No recent heartbeat detected. Restarting sniper bot...');
  exec('pm2 restart sniper', (err) => {
    if (err) {
      console.error('[HealthCheck] ❌ Failed to restart:', err);
    } else {
      console.log('[HealthCheck] 🔁 Bot restarted successfully.');
      if (global.sendTelegramMessage) {
        global.sendTelegramMessage('⚠️ *Watchdog Triggered*\nBot was unresponsive and has been *restarted* by the watchdog.', {
          parse_mode: 'Markdown'
        });
      }
    }
  });
}

// ✅ Main logic
if (!isBotHealthy()) {
  restartBot();
} else {
  console.log('[HealthCheck] ✅ Bot is healthy.');
}

// ✅ Ensure graceful exit to prevent zombie processes
setTimeout(() => process.exit(0), 1000);
