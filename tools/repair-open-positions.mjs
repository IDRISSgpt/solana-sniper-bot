// File: tools/repair-open-positions.mjs
// One-off repair for backfilled positions with zero basis.
//
// What this does
//  - Reads ./data/positions.open.json (or --file=PATH)
//  - For any row with qty>0 and (avgPriceSol<=0 && costSol<=0), fetches a price in SOL from Dexscreener
//  - Sets avgPriceSol, costSol, and venue="repaired"
//  - Uses the bot’s resilient HTTP wrapper (per-domain quotas, DS 429 backoff, timeouts, retries)
//
// Usage:
//   node tools/repair-open-positions.mjs --write
//
// Options:
//   --min-liq-usd=NUM     default 1000; skip tokens whose best pair has lower USD liquidity
//   --dry                 default false; don’t write file, just show a summary
//   --file=PATH           default ./data/positions.open.json
//   --timeout-ms=NUM      per-request timeout (ms), default 8000
//   --retries=NUM         DS request retries, default 1
//
// Notes:
//  • If a pair doesn’t report priceNative (SOL), we derive priceSol = priceUsd / SOL_USD.
//  • SOL_USD is fetched once from Dexscreener (WSOL token) and cached.
//  • Writes atomically (file.tmp → file) when --write is supplied.

import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { jFetchJson } from '../bot/utils/http.mjs';

// ---- tiny CLI parse ----
const args = Object.fromEntries(
  process.argv.slice(2).map(s => {
    const m = s.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] ?? true] : [s, true];
  })
);

const FILE = path.resolve(process.cwd(), String(args.file || './data/positions.open.json'));
const WRITE = !!args.write && !args.dry;
const MIN_LIQ_USD = Number.isFinite(Number(args['min-liq-usd'])) ? Number(args['min-liq-usd']) : 1000;
const TIMEOUT_MS = Number.isFinite(Number(args['timeout-ms'])) ? Number(args['timeout-ms']) : Number(process.env.HTTP_TIMEOUT_MS ?? 8000);
const RETRIES    = Number.isFinite(Number(args['retries'])) ? Number(args['retries']) : 1;

async function readJson(file) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    try { return JSON.parse(raw || '[]'); }
    catch (e) {
      console.error(`[repair-open-positions] ❌ JSON parse error in ${file}:`, e.message);
      process.exit(1);
    }
  } catch (e) {
    console.error(`[repair-open-positions] ❌ Failed to read ${file}:`, e.message);
    process.exit(1);
  }
}

async function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2));
  await fs.rename(tmp, file);
}

/* -------------------------------- Dexscreener helpers ------------------------------- */

const DS_BASE = 'https://api.dexscreener.com/latest/dex';

// cached SOL USD
let _solUsdCache = null;

async function fetchSolUsd() {
  if (_solUsdCache && _solUsdCache.freshUntil > Date.now()) return _solUsdCache.value;

  // WSOL mint
  const wsol = 'So11111111111111111111111111111111111111112';
  const url = `${DS_BASE}/tokens/${encodeURIComponent(wsol)}`;

  const { ok, json } = await jFetchJson(url, {
    // DS hosts are auto-tagged as "DEX" by http.mjs; no need to set domain
    timeoutMs: TIMEOUT_MS,
    retries: RETRIES,
  });

  if (!ok || !json || !Array.isArray(json.pairs) || !json.pairs.length) {
    // leave cache null; caller will treat as unknown
    return null;
  }

  // Take the highest-liquidity WSOL pair priceUsd as SOL_USD
  const pairs = [...json.pairs].sort((a, b) => (Number(b?.liquidity?.usd || 0) - Number(a?.liquidity?.usd || 0)));
  const best = pairs[0];
  const solUsd = Number(best?.priceUsd || 0) || null;

  if (solUsd && solUsd > 0) {
    _solUsdCache = { value: solUsd, freshUntil: Date.now() + 60_000 }; // cache 60s
    return solUsd;
  }
  return null;
}

async function bestDexPair(mint) {
  const url = `${DS_BASE}/tokens/${encodeURIComponent(mint)}`;
  const { ok, json } = await jFetchJson(url, {
    timeoutMs: TIMEOUT_MS,
    retries: RETRIES,
  });
  if (!ok || !json || !Array.isArray(json.pairs) || !json.pairs.length) return null;

  // Sort by liquidity.usd desc (fallback 0)
  const pairs = [...json.pairs].sort((a, b) => (Number(b?.liquidity?.usd || 0) - Number(a?.liquidity?.usd || 0)));
  const top = pairs[0];
  const liqUsd = Number(top?.liquidity?.usd || 0);

  // Prefer priceNative (already in SOL on Solana)
  let priceSol = Number(top?.priceNative || 0);

  // If not present, derive from USD if possible
  if (!(priceSol > 0)) {
    const priceUsd = Number(top?.priceUsd || 0);
    if (priceUsd > 0) {
      const solUsd = await fetchSolUsd();
      if (solUsd && solUsd > 0) priceSol = priceUsd / solUsd;
    }
  }

  if (!(priceSol > 0)) return { liqUsd, priceSol: 0, dexId: top?.dexId, pairAddress: top?.pairAddress };

  return { priceSol, liqUsd, dexId: top?.dexId, pairAddress: top?.pairAddress };
}

function fixRow(row, priceSol) {
  const qty = Number(row?.qty || 0);
  const avg = Number(row?.avgPriceSol || 0);
  const cost = Number(row?.costSol || 0);
  if (!(qty > 0) || avg > 0 || cost > 0) return null;

  const avgPriceSol = Number(priceSol);
  const costSol = qty * avgPriceSol;

  const patched = { ...row };
  patched.avgPriceSol = avgPriceSol;
  patched.costSol = costSol;
  // Flip venue so autosell daemons that ignore "backfill" will consider this row
  if (!patched.venue || String(patched.venue).toLowerCase() === 'backfill') {
    patched.venue = 'repaired';
  }
  // Ensure timestamps exist (leave existing values intact)
  patched.firstAt = patched.firstAt || new Date().toISOString();
  patched.lastBuyAt = patched.lastBuyAt || patched.firstAt;

  return patched;
}

/* ----------------------------------- main ----------------------------------- */

(async () => {
  console.log(`[repair-open-positions] Reading ${FILE} …`);
  const list = await readJson(FILE);
  if (!Array.isArray(list)) {
    console.error(`[repair-open-positions] ❌ Expected an array in ${FILE}`);
    process.exit(1);
  }

  let scanned = 0, patched = 0, skippedLowLiq = 0, noPair = 0, noPrice = 0;
  const out = [];
  for (const row of list) {
    scanned++;
    const qty = Number(row?.qty || 0);
    const avg = Number(row?.avgPriceSol || 0);
    const cost = Number(row?.costSol || 0);

    // Only touch zero-basis rows with >0 qty
    if (!(qty > 0) || avg > 0 || cost > 0) {
      out.push(row);
      continue;
    }

    const mint = row?.mint;
    if (!mint) { out.push(row); continue; }

    try {
      const info = await bestDexPair(mint);
      if (!info) { noPair++; out.push(row); continue; }
      if (info.liqUsd < MIN_LIQ_USD) { skippedLowLiq++; out.push(row); continue; }
      if (!(info.priceSol > 0)) { noPrice++; out.push(row); continue; }

      const patchedRow = fixRow(row, info.priceSol);
      if (patchedRow) {
        patched++;
        out.push(patchedRow);
        console.log(`  ✔ ${mint}  price≈${info.priceSol} SOL  liq≈$${Math.round(info.liqUsd)}  → avg/cost set, venue=repaired`);
      } else {
        out.push(row);
      }
    } catch (e) {
      console.warn(`  ⚠️  ${row?.mint}: ${e?.message || e}`);
      out.push(row);
    }
  }

  console.log(`[repair-open-positions] scanned=${scanned} patched=${patched} lowLiqSkipped=${skippedLowLiq} noPair=${noPair} noPrice=${noPrice}`);
  if (WRITE) {
    await writeJsonAtomic(FILE, out);
    console.log(`[repair-open-positions] ✅ Wrote ${FILE}`);
  } else {
    console.log(`[repair-open-positions] (dry run) No changes written. Add --write to persist.`);
  }
})().catch(err => {
  console.error(`[repair-open-positions] ❌`, err?.message || err);
  process.exit(1);
});
