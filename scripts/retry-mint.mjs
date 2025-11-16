// scripts/retry-mint.mjs
import dotenv from 'dotenv';
dotenv.config({ override: true });

import fs from 'fs';
import path from 'path';

const MISSED_PATH = path.resolve('data', 'missed.json');

async function loadRetryModule() {
  const mod = await import('../bot/utils/missedRetry.mjs').catch((e) => {
    throw new Error(`failed to import missedRetry.mjs: ${e?.message || e}`);
  });

  // Try common export names
  if (typeof mod.runMissedRetry === 'function') return mod.runMissedRetry;
  if (typeof mod.retryMissed === 'function') return mod.retryMissed;
  if (typeof mod.default === 'function') return mod.default;
  // if the module exported an object with functions
  if (mod && typeof mod === 'object') {
    const keys = Object.keys(mod);
    for (const k of keys) {
      if (typeof mod[k] === 'function' && /miss/i.test(k)) return mod[k];
    }
  }
  throw new Error('No suitable retry function found in missedRetry.mjs (checked runMissedRetry / retryMissed / default).');
}

async function main() {
  console.log('🔁 Starting missed-mint retry pass...');
  if (!fs.existsSync(MISSED_PATH)) {
    console.log('⚠️ No missed.json found at', MISSED_PATH);
    return;
  }

  const fn = await loadRetryModule();
  console.log('ℹ️ Using retry function:', fn.name || '<anonymous>');

  try {
    const before = JSON.parse(fs.readFileSync(MISSED_PATH, 'utf8') || '{}');
    console.log(`📄 Loaded ${Object.keys(before).length} missed mints`);

    // call function; accept it being async or sync
    const res = await Promise.resolve(fn({ dryRun: process.env.DRY_RUN === '1' }));
    console.log('\n✅ Retry pass complete.\n');

    const after = JSON.parse(fs.readFileSync(MISSED_PATH, 'utf8') || '{}');
    console.log(`🧾 Updated missed.json (${Object.keys(after).length} entries remain)\n`);
    if (res?.stats) console.log('📊 Stats:', res.stats);
  } catch (e) {
    console.error('❌ Retry process failed:', e?.message || e);
  }
}

main();
