// File: scripts/cleanTrades.mjs

import fs from 'fs';
import path from 'path';

const tradesPath = path.resolve('./data/trades.json');
const backupPath = path.resolve(`./data/trades-backup-${Date.now()}.json`);

try {
  if (!fs.existsSync(tradesPath)) {
    console.error('❌ trades.json not found.');
    process.exit(1);
  }

  const raw = fs.readFileSync(tradesPath, 'utf-8');
  const trades = JSON.parse(raw);

  // Keep only fully formed buy+sell trades
  const cleaned = trades.filter(t =>
    typeof t.buyAmount === 'number' &&
    typeof t.sellAmount === 'number' &&
    typeof t.profit === 'number'
  );

  // Backup original file
  fs.writeFileSync(backupPath, raw);
  // Save cleaned data
  fs.writeFileSync(tradesPath, JSON.stringify(cleaned, null, 2));

  console.log(`✅ Cleaned trades.json`);
  console.log(`📦 Backup saved at: ${backupPath}`);
  console.log(`🧮 ${trades.length - cleaned.length} invalid trades removed.`);
} catch (err) {
  console.error('❌ Error cleaning trades.json:', err.message);
  process.exit(1);
}
