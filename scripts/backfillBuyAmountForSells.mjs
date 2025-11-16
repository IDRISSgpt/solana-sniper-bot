// File: scripts/backfillBuyAmountForSells.mjs
// Usage: TG_DISABLE_POLLING=true node scripts/backfillBuyAmountForSells.mjs
//
// Strong backfill for SELL rows missing buyAmount.
// Strategy:
//   1) Prefer closest-in-time BUY (same mint) from trades.json (search both directions).
//   2) If none, try any BUY of same mint in the file (fallback).
//   3) If none exist anywhere, set buyAmount = 0 with repairSource='assumed_zero_no_buy'.
// Also:
//   - If SELL.sellAmount is null but amountSol exists, copy it to sellAmount.
//   - Recompute profit/profitGross/profitNet using fees present.
//   - Atomic write with a timestamped backup.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = process.cwd();
const TRADES = path.resolve(ROOT, 'data', 'trades.json');
const BACKUP_DIR = path.resolve(ROOT, 'data');

function nowIso(){ return new Date().toISOString(); }
function n0(v){ const x=Number(v); return Number.isFinite(x)?x:0; }

function readJson(p, fb){
  try{
    if (!fs.existsSync(p)) return fb;
    const t = fs.readFileSync(p, 'utf8');
    return t ? JSON.parse(t) : fb;
  }catch(e){ console.error('[backfill] read fail', p, e?.message||e); return fb; }
}
function writeJsonAtomic(p, obj){
  try{
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, p);
    return true;
  }catch(e){ console.error('[backfill] write fail', e?.message||e); return false; }
}
function backupFile(src){
  try{
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const bak = path.join(BACKUP_DIR, path.basename(src) + '.bak.' + Date.now());
    fs.copyFileSync(src, bak);
    return bak;
  }catch(e){ console.warn('[backfill] backup failed:', e?.message||e); return null; }
}

function recomputePnL(sellRow){
  const sell = n0(sellRow.sellAmount ?? sellRow.amountSol);
  const buy  = n0(sellRow.buyAmount);
  const gross = sell - buy;
  const fees  = n0(sellRow.feeBuySol) + n0(sellRow.feeSellSol);
  sellRow.profitGross = gross;
  // If either fee is unknown, keep net==gross; else subtract both fees
  const haveAnyFee = Number.isFinite(sellRow.feeBuySol) || Number.isFinite(sellRow.feeSellSol);
  sellRow.profitNet = haveAnyFee ? (gross - fees) : gross;
  sellRow.profit    = sellRow.profitNet;
}

function closestBuyByTime(trades, sellIndex){
  const s = trades[sellIndex];
  if (!s || s.type !== 'sell' || !s.mint) return null;

  // Gather all buys for that mint with a timestamp
  const buys = [];
  for (let i=0;i<trades.length;i++){
    const t = trades[i];
    if (t && t.type==='buy' && t.mint===s.mint){
      // prefer t.timestamp, else parse time string, else index as proxy
      const ts = Number.isFinite(t.timestamp) ? t.timestamp :
                 (t.time ? Date.parse(t.time) : (i*1));
      buys.push({ idx:i, ts, row:t });
    }
  }
  if (!buys.length) return null;

  const sellTs = Number.isFinite(s.timestamp) ? s.timestamp :
                 (s.time ? Date.parse(s.time) : (sellIndex*1));

  // Find absolute closest timestamp difference
  let best = null;
  let bestAbs = Infinity;
  for (const b of buys){
    const diff = Math.abs((b.ts||0) - (sellTs||0));
    if (diff < bestAbs){ bestAbs = diff; best = b; }
  }
  return best ? best.row : null;
}

(function main(){
  if (!fs.existsSync(TRADES)){
    console.error('[backfill] trades.json not found at', TRADES);
    process.exit(1);
  }

  const bak = backupFile(TRADES);
  if (bak) console.log('[backfill] Backup saved:', bak);

  const trades = readJson(TRADES, []);
  if (!Array.isArray(trades)){
    console.error('[backfill] trades.json is not an array; abort.');
    process.exit(1);
  }

  let fixed = 0, assumedZero = 0, touched = 0, already = 0;
  const patchedTxs = [];

  for (let i=0;i<trades.length;i++){
    const row = trades[i];
    if (!row || row.type !== 'sell') continue;

    const hasBuy = Number.isFinite(Number(row.buyAmount));
    const needBuy = !hasBuy;

    // Normalize sellAmount if only amountSol exists
    if (row.sellAmount == null && Number.isFinite(Number(row.amountSol))){
      row.sellAmount = Number(row.amountSol);
      touched++;
    }

    if (!needBuy) {
      // still recompute profit if missing/NaN
      if (!Number.isFinite(row.profit) || !Number.isFinite(row.profitGross) || row.profitNet == null){
        recomputePnL(row);
        row.repairedAt = nowIso();
        row.repairSource = (row.repairSource||'') + (row.repairSource?'|':'') + 'recompute_only';
        touched++;
      } else {
        already++;
      }
      continue;
    }

    // Find closest buy (anywhere in file, both directions)
    const bestBuy = closestBuyByTime(trades, i);

    if (bestBuy && Number.isFinite(Number(bestBuy.buyAmount))){
      row.buyAmount = Number(bestBuy.buyAmount);
      // carry buy fees if missing on the sell row
      if (!Number.isFinite(Number(row.feeBuySol)) && Number.isFinite(Number(bestBuy.feeBuySol))) {
        row.feeBuySol = Number(bestBuy.feeBuySol);
      }
      if (!Number.isFinite(Number(row.feeBuyLamports)) && Number.isFinite(Number(bestBuy.feeBuyLamports))) {
        row.feeBuyLamports = Number(bestBuy.feeBuyLamports);
      }
      row.repairedAt = nowIso();
      row.repairSource = 'closest_buy_anywhere';
      recomputePnL(row);
      fixed++;
      patchedTxs.push(row.txid || row.signature || '(no-txid)');
      continue;
    }

    // No buy exists anywhere for this mint -> explicit zero
    row.buyAmount = 0;
    row.repairedAt = nowIso();
    row.repairSource = 'assumed_zero_no_buy';
    recomputePnL(row);
    assumedZero++;
    patchedTxs.push(row.txid || row.signature || '(no-txid)');
  }

  const ok = writeJsonAtomic(TRADES, trades);
  if (!ok){
    console.error('[backfill] write failed; restoring backup');
    if (bak && fs.existsSync(bak)) fs.copyFileSync(bak, TRADES);
    process.exit(2);
  }

  console.log(`[backfill] Done. Fixed=${fixed}  AssumedZero=${assumedZero}  RecomputedOnly=${touched}  AlreadyOK=${already}`);
  if (patchedTxs.length){
    console.log('[backfill] Patched txids (first 20):', patchedTxs.slice(0,20));
  }
})();
