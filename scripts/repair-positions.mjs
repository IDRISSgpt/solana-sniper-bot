// scripts/repair-positions.mjs
// Fixes bad mints (…pump suffix), dedupes, and fills qty from chain if zero.

import 'dotenv/config';
import { normalizeMint, fetchUiBalanceForMint } from '../tools/positionsStore.mjs';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const OPEN_FILE = path.join(DATA_DIR, 'positions.open.json');

async function readOpen() {
  try {
    const txt = fs.readFileSync(OPEN_FILE, 'utf8') || '[]';
    const arr = JSON.parse(txt);
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}
async function writeOpen(arr) {
  const tmp = OPEN_FILE + '.tmp';
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(tmp, JSON.stringify(arr, null, 2));
  await fsp.rename(tmp, OPEN_FILE);
}

async function main() {
  const arr = await readOpen();
  if (!arr.length) { console.log('[repair] nothing to repair'); return; }

  const merged = new Map();
  for (const row of arr) {
    const m = normalizeMint(row?.mint);
    if (!m) continue;
    const prev = merged.get(m) || { mint: m, qty: 0, costSol: 0, avgPriceSol: null, firstAt: row.firstAt || row.lastBuyAt || new Date().toISOString(), lastBuyAt: row.lastBuyAt || row.firstAt || new Date().toISOString(), lastSig: row.lastSig || null, venue: row.venue || 'unknown' };
    prev.qty += Math.max(0, Number(row.qty || 0));
    prev.costSol += Math.max(0, Number(row.costSol || 0));
    prev.lastBuyAt = String(prev.lastBuyAt).localeCompare(String(row.lastBuyAt || '')) >= 0 ? prev.lastBuyAt : (row.lastBuyAt || prev.lastBuyAt);
    prev.firstAt  = String(prev.firstAt ).localeCompare(String(row.firstAt  || '')) <= 0 ? prev.firstAt  : (row.firstAt  || prev.firstAt);
    prev.lastSig  = row.lastSig || prev.lastSig;
    prev.venue    = row.venue || prev.venue;
    merged.set(m, prev);
  }

  // fill qty if zero
  for (const [m, row] of merged) {
    if (!(row.qty > 0)) {
      const q = await fetchUiBalanceForMint(m).catch(() => 0);
      row.qty = Math.max(0, q);
    }
    row.avgPriceSol = row.qty > 0 ? (row.costSol / row.qty) : null;
  }

  const out = [...merged.values()].filter(r => r.qty > 0 || r.costSol > 0);
  await writeOpen(out);
  console.log(`[repair] wrote ${out.length} positions → ${OPEN_FILE}`);
}

main().catch(e => { console.error('[repair] error:', e?.message || e); process.exit(1); });
