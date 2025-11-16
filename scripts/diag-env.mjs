// File: scripts/diag-env.mjs
// Usage: node scripts/diag-env.mjs
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
dotenv.config({ override: true });

function mask(v, keep=8){
  if (!v) return '(missing)';
  const s = String(v);
  if (s.length <= keep) return '*'.repeat(s.length);
  return s.slice(0, keep) + '…';
}
function headList(v){ return (v||'').split(',')[0] + ((v||'').includes(',') ? ' (+more)' : ''); }

const root = process.cwd();
const envPath = path.join(root, '.env');

const out = {
  cwd: root,
  envFileExists: fs.existsSync(envPath),
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN ? mask(process.env.TELEGRAM_BOT_TOKEN) : '(missing)',
  TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID || '(missing)',
  TELEGRAM_DISABLE: process.env.TELEGRAM_DISABLE ?? '(unset)',
  TG_DISABLE_POLLING: process.env.TG_DISABLE_POLLING ?? '(unset)',
  SCAN_RPC_URL: process.env.SCAN_RPC_URL || '(missing)',
  RPC_WS_URLS: headList(process.env.RPC_WS_URLS),
  RPC_URLS: headList(process.env.RPC_URLS),
  JUP_API_KEY: process.env.JUP_API_KEY ? mask(process.env.JUP_API_KEY) : '(missing)',
  JUP_BASE_URL: process.env.JUP_BASE_URL || '(unset)',
  HTTP_COOLDOWN_JUP_MS: process.env.HTTP_COOLDOWN_JUP_MS || '(unset)',
  JUP_QPM: process.env.JUP_QPM || '(unset)',
  JUP_CONCURRENCY: process.env.JUP_CONCURRENCY || '(unset)',
  BUY_AMOUNT_SOL: process.env.BUY_AMOUNT_SOL || '(unset)',
  SELL_LP_MIN_SOL: process.env.SELL_LP_MIN_SOL || '(unset)',
  IGNORE_NOT_TRADABLE: process.env.IGNORE_NOT_TRADABLE || '(unset)',
  RAW_FIRST: process.env.RAW_FIRST || '(unset)',
  ALLOW_EXIT_ANY_DEX: process.env.ALLOW_EXIT_ANY_DEX || '(unset)',
};
console.log(JSON.stringify(out, null, 2));
