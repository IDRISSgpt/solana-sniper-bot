// File: scripts/test-attempts.mjs
// Purpose: Verify attemptsTracker event emitter + NDJSON logging live

import '../bot/utils/env.mjs';
import dotenv from 'dotenv';
dotenv.config();

import { emitter, addAttempt, getAttempts } from '../bot/utils/attemptsTracker.mjs';
import fs from 'fs';
import path from 'path';

const DATA_DIR = process.env.DATA_DIR || './data';
const ATTEMPTS_LOG_PATH = path.join(DATA_DIR, 'attempts.log');

// 1️⃣ Subscribe to live emitter events
emitter.on('attempt', (event, mint, meta) => {
  console.log(`[EVENT] attempt: ${event} | mint=${mint}`);
  console.log('meta:', meta);
});

emitter.on('SOLD', (mint, meta) => {
  console.log(`[EVENT] SOLD: ${mint}`, meta);
});

// 2️⃣ Run a few test adds
console.log('\n🧪 Running test attempts...');
addAttempt('SOLD', '7xTESTMint11111111111111111111111111111', { via: 'DRY_RUN', amount: 0.01 });
addAttempt('FAIL', '7xTESTMint11111111111111111111111111111', { error: 'No route' });
addAttempt('PARKED', '7xTESTMint22222222222222222222222222222', { msLeft: 30000 });

await new Promise(r => setTimeout(r, 500));

// 3️⃣ Check if log file updated
if (fs.existsSync(ATTEMPTS_LOG_PATH)) {
  const lines = fs.readFileSync(ATTEMPTS_LOG_PATH, 'utf8').trim().split('\n');
  const last = lines.slice(-3);
  console.log(`\n📜 Last ${last.length} lines from attempts.log:`);
  console.log(last.join('\n'));
} else {
  console.warn('⚠️ No attempts.log found in', ATTEMPTS_LOG_PATH);
}

// 4️⃣ Verify stored attempts JSON
const latest = await getAttempts({ limit: 5 });
console.log(`\n📊 Latest attempts (JSON view):`);
for (const row of latest) {
  console.log(`- ${row.status} | ${row.mint} | reason=${row.reason || 'N/A'} | source=${row.source}`);
}

console.log('\n✅ Test complete.');
process.exit(0);
