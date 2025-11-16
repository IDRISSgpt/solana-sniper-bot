#!/usr/bin/env node
/**
 * progressDaemon.mjs
 * Periodically run `scripts/progress.mjs scan:update` and `scripts/progress.mjs send`.
 * Intended to be run under PM2 for auto-restart and easy logging.
 */
import { exec } from 'child_process';
import { promisify } from 'util';
const sh = promisify(exec);

const ROOT = process.cwd(); // should be /home/idriss/solana-sniper-bot when PM2 runs
const INTERVAL_MS = Number(process.env.PROGRESS_INTERVAL_MS || 60_000);

function strip(s='') { return String(s || '').trim(); }

async function runCmd(cmd) {
  try {
    const { stdout, stderr } = await sh(cmd, { cwd: ROOT, timeout: 120_000 });
    if (stdout) console.log('[stdout]', strip(stdout));
    if (stderr) console.log('[stderr]', strip(stderr));
    return true;
  } catch (err) {
    console.error('[cmd error]', err?.message || err);
    return false;
  }
}

async function mainLoop() {
  console.log(`[progressDaemon] starting loop interval=${INTERVAL_MS}ms root=${ROOT}`);
  while (true) {
    try {
      console.log('[progressDaemon] running: scan:update');
      await runCmd('node scripts/progress.mjs scan:update');

      console.log('[progressDaemon] running: send');
      await runCmd('node scripts/progress.mjs send');
    } catch (err) {
      console.error('[progressDaemon] loop error', err?.message || err);
    }
    await new Promise(r => setTimeout(r, INTERVAL_MS));
  }
}

mainLoop().catch(e => { console.error(e); process.exit(1); });
