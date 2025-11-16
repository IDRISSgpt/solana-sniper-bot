// bot/utils/notTradableGuard.mjs
import fs from 'fs';
import path from 'path';

const NOT_TRADABLE_FILE = path.resolve(process.cwd(), 'data', 'notTradable.json');

export function loadNotTradable() {
  try {
    if (!fs.existsSync(NOT_TRADABLE_FILE)) return {};
    return JSON.parse(fs.readFileSync(NOT_TRADABLE_FILE, 'utf8') || '{}');
  } catch (e) {
    console.error('[notTradableGuard] load error', e?.message || e);
    return {};
  }
}

export function isMarkedNotTradable(mint) {
  const t = loadNotTradable();
  return Boolean(t && t[mint]);
}
