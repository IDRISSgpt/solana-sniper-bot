// File: scripts/compare15d.mjs
// Compare performance for the last N days (A) vs the prior N days (B)
//
// Usage:
//   node scripts/compare15d.mjs            # default: 15d, auto (logs)
//   node scripts/compare15d.mjs 7          # 7d window, auto (logs)
//   node scripts/compare15d.mjs 7 logs     # force logs
//   LOG_FILES="/path/a.log,/path/a.log.1" LOG_MB_CAP=300 node scripts/compare15d.mjs 7 logs
//
// Output:
//   - Pretty console table
//   - JSON:  reports/compare-<Nd>-<YYYY-MM-DD>.json
//   - CSVs:  reports/compare-<Nd>-<YYYY-MM-DD>.csv (summary)
//            reports/compare-<Nd>-<YYYY-MM-DD>-venues.csv (recent buys by venue)
//
// Notes:
//   • We scan rotated logs (PM2 style) newest-to-oldest but read in chronological
//     order internally so we can correlate "first seen" → buy etc.
//   • If LOG_MB_CAP is set (or arg #3 when forcing logs), we tail across files
//     up to that many MB to keep it fast on big boxes.

import fs from 'fs';
import path from 'path';
import os from 'os';
import readline from 'readline';

// ----------------------------- CLI / ENV -----------------------------------
const DAYS = Number(process.argv[2] ?? 15);
const FORCE_SRC = (process.argv[3] || '').toLowerCase(); // 'logs' supported
const MB_CAP_ARG = Number(process.argv[4] ?? NaN);
const LOG_MB_CAP = Number.isFinite(MB_CAP_ARG)
  ? MB_CAP_ARG
  : Number(process.env.LOG_MB_CAP ?? 150); // MB across rotated logs
const REPORT_DIR = path.resolve('reports');
if (!fs.existsSync(REPORT_DIR)) fs.mkdirSync(REPORT_DIR, { recursive: true });

// ----------------------------- Time windows --------------------------------
const nowMs = Date.now();
const oneDay = 24 * 60 * 60 * 1000;
const A_START = nowMs - DAYS * oneDay;
const A_END = nowMs;
const B_START = nowMs - 2 * DAYS * oneDay;
const B_END = A_START;

function bucketFor(ts) {
  if (ts >= A_START && ts < A_END) return 'A';
  if (ts >= B_START && ts < B_END) return 'B';
  return null;
}

// ----------------------------- Log discovery -------------------------------
function candidateLogs() {
  const envList = String(process.env.LOG_FILES || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  let paths = [];
  if (envList.length) {
    paths = envList;
  } else {
    const home = os.homedir();
    const pm2Dir = path.join(home, '.pm2', 'logs');
    const base = path.join(pm2Dir, 'sniper-out.log');
    const altBase = path.resolve('sniper-out.log');
    const altDir = path.resolve('logs', 'sniper-out.log');

    const candidates = [];
    // PM2 rotated set
    for (let i = 0; i <= 9; i++) {
      candidates.push(i === 0 ? base : `${base}.${i}`);
    }
    // Local fallbacks
    candidates.push(altBase);
    for (let i = 1; i <= 5; i++) candidates.push(`${altBase}.${i}`);
    candidates.push(altDir);
    for (let i = 1; i <= 5; i++) candidates.push(`${altDir}.${i}`);

    paths = candidates;
  }

  const existing = paths
    .filter(p => {
      try { return fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; }
    })
    .map(p => ({ file: p, stat: fs.statSync(p) }));

  // Sort by mtime ascending so we can read oldest→newest
  existing.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs);
  return existing;
}

function computeSlices(files, capMB) {
  if (!files.length) return [];
  const capBytes = Math.max(0, Number(capMB) * 1024 * 1024);
  if (!capBytes) {
    return files.map(f => ({ file: f.file, start: 0, size: f.stat.size }));
  }

  const total = files.reduce((s, f) => s + f.stat.size, 0);
  const cutoff = Math.max(0, total - capBytes);

  const slices = [];
  let acc = 0;
  for (const f of files) {
    const begin = acc;
    const end = acc + f.stat.size;
    acc = end;
    if (end <= cutoff) continue; // skip entirely
    const startInFile = Math.max(0, cutoff - begin);
    slices.push({ file: f.file, start: startInFile, size: f.stat.size - startInFile });
  }
  return slices;
}

// ----------------------------- Aggregation ---------------------------------
function makeAgg() {
  return {
    records: 0,
    mints: new Set(),
    buys: 0,
    notTradable: 0,
    rateLimits: 0,
    timeToBuySamples: [],     // ms
    routeToBuySamples: [],    // ms
    routeReady: 0,            // occurrences
    routeReadyMeteora: 0,     // occurrences
    routeReadyButLpSkip: 0,   // occurrences
    buysByVenue: new Map(),   // venue -> count
    meteoraWins: 0,
  };
}
const A = makeAgg();
const B = makeAgg();

const firstSeen = { A: new Map(), B: new Map() };  // mint -> ts
const routeFirst = { A: new Map(), B: new Map() }; // mint -> ts

// ----------------------------- Parsing helpers -----------------------------
const RE_TS = /^\[([0-9]{4}-[0-9]{2}-[0-9]{2}T[^\]]+)\]/;
const RE_CHECKING = /Checking mint:\s+([A-Za-z0-9]{32,44})/i;
const RE_NEW_MINT = /New mint:\s+([A-Za-z0-9]{32,44})/i;
const RE_ROUTE_OK  = /wsLiqProbe.*Route exists.*for\s+([A-Za-z0-9]{32,44})/i;
const RE_ROUTE_DLMM = /Meteora-only route exists.*for\s+([A-Za-z0-9]{32,44})/i;
const RE_ROUTE_BYPASS = /handleMint.*Route ready.*bypass/i;
const RE_BUY = /✅ .*Bought\s+([A-Za-z0-9]{32,44})\s+via\s+([A-Za-z0-9\-]+)/i;
const RE_NOT_TRADABLE = /NOT_TRADABLE/i;
const RE_RATE_LIMIT = /RATE_LIMIT|429|Too ?many requests/i;

function venueLabel(v) {
  const s = String(v || '');
  if (/meteora/i.test(s)) return 'JUP-Meteora';
  if (/raydium/i.test(s)) return 'Raydium';
  if (/jup|jupiter/i.test(s)) return 'Jupiter';
  return s || 'Other';
}

function addBuy(agg, bucket, mint, venue, tBuy) {
  agg.buys++;
  const v = venueLabel(venue);
  agg.buysByVenue.set(v, (agg.buysByVenue.get(v) || 0) + 1);
  if (v === 'JUP-Meteora') agg.meteoraWins++;

  const tSeen = firstSeen[bucket].get(mint);
  if (Number.isFinite(tSeen)) {
    const dt = tBuy - tSeen;
    if (dt >= 0 && dt < 1000 * 60 * 60 * 24 * 7) agg.timeToBuySamples.push(dt); // guard 7d
  }
  const tRoute = routeFirst[bucket].get(mint);
  if (Number.isFinite(tRoute)) {
    const dt = tBuy - tRoute;
    if (dt >= 0 && dt < 1000 * 60 * 60 * 24 * 7) agg.routeToBuySamples.push(dt);
  }
}

function parseLine(ts, line) {
  const b = bucketFor(ts);
  if (!b) return;

  const agg = b === 'A' ? A : B;
  agg.records++;

  // unique mint discovery
  let m;
  if ((m = line.match(RE_CHECKING))) {
    const mint = m[1];
    agg.mints.add(mint);
    if (!firstSeen[b].has(mint)) firstSeen[b].set(mint, ts);
  } else if ((m = line.match(RE_NEW_MINT))) {
    const mint = m[1];
    agg.mints.add(mint);
    if (!firstSeen[b].has(mint)) firstSeen[b].set(mint, ts);
  }

  // route ready signals
  if ((m = line.match(RE_ROUTE_OK))) {
    const mint = m[1];
    agg.routeReady++;
    if (!routeFirst[b].has(mint)) routeFirst[b].set(mint, ts);
  } else if ((m = line.match(RE_ROUTE_DLMM))) {
    const mint = m[1];
    agg.routeReadyMeteora++;
    if (!routeFirst[b].has(mint)) routeFirst[b].set(mint, ts);
  } else if (RE_ROUTE_BYPASS.test(line)) {
    agg.routeReadyButLpSkip++;
  }

  // buys (exclude TEST-MODE which doesn't contain "Bought <mint> via")
  if ((m = line.match(RE_BUY))) {
    const [, mint, venue] = m;
    addBuy(agg, b, mint, venue, ts);
  }

  if (RE_NOT_TRADABLE.test(line)) agg.notTradable++;
  if (RE_RATE_LIMIT.test(line)) agg.rateLimits++;
}

// ----------------------------- Scan logs -----------------------------------
async function scanLogs() {
  const files = candidateLogs();
  const slices = computeSlices(files, LOG_MB_CAP);
  const used = 'logs';

  for (const { file, start } of slices) {
    const stream = fs.createReadStream(file, { start });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      const m = line.match(RE_TS);
      if (!m) continue;
      const t = Date.parse(m[1]);
      if (!Number.isFinite(t)) continue;
      // Fast skip if well outside both windows
      if (t < B_START || t >= A_END) continue;
      parseLine(t, line);
    }
  }
  return used;
}

// ----------------------------- Stats/printing ------------------------------
function median(arr) {
  if (!arr || !arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
function fmtDurH(ms) {
  if (!Number.isFinite(ms)) return '—';
  const h = ms / (60 * 60 * 1000);
  return `${h.toFixed(2)}h`;
}
function diffStr(a, b) {
  const d = a - b;
  const sign = d >= 0 ? '▲ ' : '▼ ';
  return sign + Math.abs(d).toLocaleString();
}
function pct(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return '';
  const p = ((a - b) / Math.abs(b)) * 100;
  const sign = p >= 0 ? '▲ ' : '▼ ';
  return sign + Math.abs(p).toFixed(1) + '%';
}
function lineRow(label, a, b, { fmt = (x) => String(x), showPct = false } = {}) {
  const aNum = Number.isFinite(a) ? a : null;
  const bNum = Number.isFinite(b) ? b : null;
  const aOut = fmt(aNum ?? a);
  const bOut = fmt(bNum ?? b);
  const delta =
    Number.isFinite(aNum) && Number.isFinite(bNum) ? diffStr(aNum, bNum) : '—';
  const pctOut =
    showPct && Number.isFinite(aNum) && Number.isFinite(bNum) && bNum !== 0
      ? '  ' + pct(aNum, bNum)
      : '';
  console.log(
    label.padEnd(20),
    String(aOut).padEnd(10),
    String(bOut).padEnd(10),
    String(delta).padStart(8),
    pctOut
  );
}

function printReport(AggA, AggB, used) {
  console.log(`\n=== Performance: last ${DAYS}d (A) vs prior ${DAYS}d (B) ===`);
  console.log(`source: ${used}`);
  console.log('-----------------------------------------------');
  console.log('Metric'.padEnd(20), 'A (recent)'.padEnd(10), 'B (prior)'.padEnd(10), 'Δ'.padStart(8));
  console.log('-'.repeat(60));

  const convA = AggA.mints.size ? AggA.buys / AggA.mints.size : 0;
  const convB = AggB.mints.size ? AggB.buys / AggB.mints.size : 0;

  lineRow('Records', AggA.records, AggB.records);
  lineRow('Unique mints', AggA.mints.size, AggB.mints.size);
  lineRow('Buys', AggA.buys, AggB.buys);
  lineRow('Conv / mint', convA, convB, { fmt: (x) => (Number.isFinite(x) ? x.toFixed(4) : '0.0000'), showPct: true });
  lineRow('NOT_TRADABLE', AggA.notTradable, AggB.notTradable);
  lineRow('Rate limits', AggA.rateLimits, AggB.rateLimits);

  const medBuyA = median(AggA.timeToBuySamples);
  const medBuyB = median(AggB.timeToBuySamples);
  lineRow('Median time→buy', medBuyA, medBuyB, { fmt: fmtDurH });

  lineRow('Route-ready', AggA.routeReady, AggB.routeReady);
  lineRow('Route-ready (DLMM)', AggA.routeReadyMeteora, AggB.routeReadyMeteora);

  const medRtBuyA = median(AggA.routeToBuySamples);
  const medRtBuyB = median(AggB.routeToBuySamples);
  lineRow('Route→buy (med)', medRtBuyA, medRtBuyB, { fmt: fmtDurH });

  lineRow('RouteReady but LP<', AggA.routeReadyButLpSkip, AggB.routeReadyButLpSkip);
  lineRow('JUP-Meteora wins', AggA.meteoraWins, AggB.meteoraWins);

  console.log('\nBuys by venue (recent):');
  if (!AggA.buysByVenue.size) {
    console.log('  (none)');
  } else {
    const entries = [...AggA.buysByVenue.entries()].sort((a, b) => b[1] - a[1]);
    for (const [v, c] of entries) console.log(`  - ${v}: ${c}`);
  }
}

// ----------------------------- Main ----------------------------------------
async function collect() {
  // Currently we only support logs, but we keep the detection for future data source.
  return await scanLogs();
}

(async function main() {
  const used = await collect();

  printReport(A, B, used);

  const out = {
    days: DAYS,
    source: used,
    generatedAt: new Date().toISOString(),
    A: {
      records: A.records,
      uniqueMints: A.mints.size,
      buys: A.buys,
      convPerMint: A.mints.size ? A.buys / A.mints.size : 0,
      notTradable: A.notTradable,
      rateLimits: A.rateLimits,
      medianTimeToBuyMs: median(A.timeToBuySamples),
      routeReady: A.routeReady,
      routeReadyMeteora: A.routeReadyMeteora,
      medianRouteToBuyMs: median(A.routeToBuySamples),
      routeReadyButLpSkip: A.routeReadyButLpSkip,
      buysByVenue: Object.fromEntries(A.buysByVenue),
      meteoraWins: A.meteoraWins,
    },
    B: {
      records: B.records,
      uniqueMints: B.mints.size,
      buys: B.buys,
      convPerMint: B.mints.size ? B.buys / B.mints.size : 0,
      notTradable: B.notTradable,
      rateLimits: B.rateLimits,
      medianTimeToBuyMs: median(B.timeToBuySamples),
      routeReady: B.routeReady,
      routeReadyMeteora: B.routeReadyMeteora,
      medianRouteToBuyMs: median(B.routeToBuySamples),
      routeReadyButLpSkip: B.routeReadyButLpSkip,
      buysByVenue: Object.fromEntries(B.buysByVenue),
      meteoraWins: B.meteoraWins,
    },
  };

  const stamp = new Date().toISOString().slice(0, 10);
  const jsonPath = path.join(REPORT_DIR, `compare-${DAYS}d-${stamp}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(out, null, 2));
  console.log(`\nSaved JSON: ${path.relative(process.cwd(), jsonPath)}\n`);

  // CSV: summary
  const csvSum = [
    [
      'window','records','uniqueMints','buys','convPerMint','notTradable',
      'rateLimits','medianTimeToBuyMs','routeReady','routeReadyMeteora',
      'medianRouteToBuyMs','routeReadyButLpSkip','meteoraWins'
    ].join(','),
    [
      'A',
      out.A.records, out.A.uniqueMints, out.A.buys,
      out.A.convPerMint, out.A.notTradable, out.A.rateLimits,
      out.A.medianTimeToBuyMs ?? '', out.A.routeReady, out.A.routeReadyMeteora,
      out.A.medianRouteToBuyMs ?? '', out.A.routeReadyButLpSkip, out.A.meteoraWins
    ].join(','),
    [
      'B',
      out.B.records, out.B.uniqueMints, out.B.buys,
      out.B.convPerMint, out.B.notTradable, out.B.rateLimits,
      out.B.medianTimeToBuyMs ?? '', out.B.routeReady, out.B.routeReadyMeteora,
      out.B.medianRouteToBuyMs ?? '', out.B.routeReadyButLpSkip, out.B.meteoraWins
    ].join(',')
  ].join('\n');
  const csvSumPath = path.join(REPORT_DIR, `compare-${DAYS}d-${stamp}.csv`);
  fs.writeFileSync(csvSumPath, csvSum);

  // CSV: buys by venue (A only)
  const venueRows = [['venue','count']];
  for (const [v,c] of Object.entries(out.A.buysByVenue)) venueRows.push([v,c].join(','));
  const csvVenuePath = path.join(REPORT_DIR, `compare-${DAYS}d-${stamp}-venues.csv`);
  fs.writeFileSync(csvVenuePath, venueRows.join('\n'));
})();
