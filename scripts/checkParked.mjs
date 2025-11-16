// File: scripts/checkParked.mjs
// Diagnose why a mint is considered PARKED (autoSell skipped)

import fs from 'fs';
import path from 'path';
import '../bot/utils/env.mjs'; // ✅ fixed relative path

const ROOT = process.cwd();
const mint = process.argv[2];
if (!mint) {
  console.error('Usage: node scripts/checkParked.mjs <MINT>');
  process.exit(1);
}

const files = [
  'data/notTradable.json',
  'data/cooldown.json',
  'data/zeroSkip.json',
  'data/sellStrikes.json',
  'data/quarantine.json',
];

console.log(`🔍 Checking parked state for ${mint}\n`);

for (const f of files) {
  const p = path.join(ROOT, f);
  if (!fs.existsSync(p)) continue;
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const json = JSON.parse(raw);
    if (Array.isArray(json)) {
      if (json.includes(mint)) console.log(`✅ Found in ${f}`);
    } else if (json[mint]) {
      console.log(`✅ Found in ${f} → ${JSON.stringify(json[mint])}`);
    }
  } catch (e) {
    console.log(`⚠️ Error reading ${f}: ${e.message}`);
  }
}

console.log('\nIf nothing shows ✅, restart autosell with FORCE_UNPARK=1 to clear runtime cache:');
console.log('  pm2 restart autosell --update-env');
