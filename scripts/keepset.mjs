// scripts/keepset.mjs
// Merge: minimal keep (MVP core) + runtime-used + PM2/ecosystem + inventory roots
// Output: data/keepset.txt and data/archive_candidates.txt
import fs from 'fs';
import path from 'path';

const ROOT = process.cwd();
const DATA = path.join(ROOT, 'data');
fs.mkdirSync(DATA, { recursive: true });

function readLines(p) {
  try { return fs.readFileSync(p, 'utf8').split('\n').map(s=>s.trim()).filter(Boolean); }
  catch { return []; }
}

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'archive') continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (/\.(mjs|js|ts)$/.test(ent.name)) out.push(path.relative(ROOT, p).split(path.sep).join('/'));
  }
  return out;
}

// Minimal must-keep for your MVP + ops (adjust if needed)
const minimalKeep = new Set([
  'start.mjs',
  'webhook.mjs',
  // Core trading
  'bot/trading/handleMint.mjs',
  'bot/utils/autoBuyREST.mjs',
  'bot/trading/exitEngine.mjs',
  'bot/daemons/autoSellDaemon.mjs',
  // Signals/venues
  'bot/listeners/wsLiqProbe.mjs',
  'bot/listeners/poolListener.mjs',
  'bot/utils/jupClient.mjs',
  'bot/utils/rpcRouter.mjs',
  'bot/utils/rateLimiters.mjs',
  'bot/utils/honeypotCheck.mjs',
  // Wallet/infra
  'bot/utils/wallet.mjs',
  'bot/utils/http.mjs',
  'bot/utils/botStatus.mjs',
  // PNL/positions
  'bot/utils/pnlTracker.mjs',
  'bot/utils/holdings.mjs',
  'tools/positionsStore.mjs',
  // Ops & UI
  'bot/utils/telegramBot.mjs',
  'scripts/doctor.mjs',
  'scripts/progress.mjs',
  // Optional AI infra
  'scripts/ai-bridge.mjs',
  'scripts/copilot.mjs',
  // Smoke & manual
  'scripts/smoke-buy.mjs',
  'scripts/smoke-sell.mjs',
  'scripts/smoke-quote.mjs',
  'scripts/manualBuy.mjs',
  'scripts/sell.mjs',
  'scripts/positions-dump.mjs',
  'scripts/repair-positions.mjs',
  'scripts/rebuild-holdings.mjs',

  // 🔒 Critical sometimes-used modules (force-keep)
  'bot/utils/autoSellREST.mjs',
  'bot/utils/jupiterV6.mjs',
  'bot/utils/raydiumSwapRaw.mjs',
  'bot/utils/meteoraSwapRaw.mjs',
  'bot/utils/sendTx.mjs',
  'bot/utils/jitoClient.mjs',
  'bot/utils/jitoBroadcast.mjs',
  'bot/utils/venueRouter.mjs',
  'bot/utils/tokenInfo.mjs',
  'bot/utils/safetyCheck.mjs',
  'bot/utils/dexPrefs.mjs',
  'bot/ai/bandit.mjs',

]);


// 1) Runtime used list from the loader
const runtimeUsed = new Set(readLines(path.join(DATA, 'used-modules.txt')));

// 2) Ecosystem/PM2 scripts (if present)
const eco = path.join(ROOT, 'ecosystem.config.js');
const ecoKeep = new Set();
try {
  const txt = fs.readFileSync(eco, 'utf8');
  for (const m of txt.matchAll(/script:\s*['"]([^'"]+)['"]/g)) {
    ecoKeep.add(m[1].trim().replace(/^\.\/+/, ''));
  }
} catch {}

// 3) Inventory roots (from data/repo-graph.json written by inventory.mjs)
const invPath = path.join(DATA, 'repo-graph.json');
const invRoots = new Set();
try {
  const inv = JSON.parse(fs.readFileSync(invPath, 'utf8'));
  for (const r of inv.roots || []) invRoots.add(r);
} catch {}

const KEEP = new Set([...minimalKeep, ...runtimeUsed, ...ecoKeep, ...invRoots]
  .map(p => p.replace(/^\.\/+/, '')));

// All project files (non-archived)
const all = walk(ROOT);

// Archive candidates = project files - KEEP - node_modules/archive (filtered already)
const candidates = all.filter(f => !KEEP.has(f));

// Write outputs
fs.writeFileSync(path.join(DATA, 'keepset.txt'), Array.from(KEEP).sort().join('\n') + '\n');
fs.writeFileSync(path.join(DATA, 'archive_candidates.txt'), candidates.sort().join('\n') + '\n');

console.log(`[keepset] KEEP: ${KEEP.size} files`);
console.log(`[keepset] CANDIDATES: ${candidates.length} files`);
console.log(`Wrote:
  - data/keepset.txt
  - data/archive_candidates.txt`);
