// File: scripts/manualTestBuy.mjs
// Simple wrapper so "manualTestBuy.mjs" runs the real manualBuyTest.mjs
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import { spawn } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Path to the real script
const targetScript = resolve(__dirname, './manualBuyTest.mjs');

// Forward all arguments to manualBuyTest.mjs
const args = process.argv.slice(2);

const child = spawn('node', [targetScript, ...args], {
  stdio: 'inherit',
});

child.on('close', (code) => {
  process.exit(code);
});
