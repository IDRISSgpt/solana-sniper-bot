#!/usr/bin/env node
// scripts/compare_from_logs.mjs
// Usage:
//   node scripts/compare_from_logs.mjs                # autodetect pm2 logs
//   node scripts/compare_from_logs.mjs 15             # pick window (days)
//   node scripts/compare_from_logs.mjs 15 /path/to/log1 [/path/to/log2]
import fs from 'fs';
import path from 'path';
import os from 'os';

const args = process.argv.slice(2);
const DAYS = Number.isFinite(Number(args[0])) ? Number(args.shift()) : 15;
const logPaths = args.length ? args : findLogs();

const now = Date.now();
const MS_DAY = 24*60*60*1000;
const startB = now - 2*DAYS*MS_DAY;
const endB   = now - DAYS*MS_DAY;
const startA = endB;
const endA   = now;

const rows = [];
for (const p of logPaths) {
  try {
    const text = fs.readFileSync(p, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const rec = parseLine(line);
      if (rec) rows.push(rec);
    }
  } catch {}
}

if (!rows.length) {
  console.log('No events parsed. Pass an explicit log file path if needed.');
  process.exit(0);
}

const A = rows.filter(r => r.ts >= startA && r.ts < endA);
const B = rows.filter(r => r.ts >= startB && r.ts < endB);
const repA = summarize(A);
const repB = summarize(B);
printReport(repA, repB, DAYS);

/* ------------- helpers ------------- */
function findLogs() {
  const out = [];
  const home = process.env.PM2_HOME || path.join(os.homedir(), '.pm2');
  const pm2Logs = path.join(home, 'logs');
  const localLogs = path.resolve('./logs');

  for (const dir of [pm2Logs, localLogs]) {
    try {
      const names = fs.readdirSync(dir);
      for (const n of names) {
        const low = n.toLowerCase();
        if ((/sniper/.test(low) || /bot/.test(low)) && (/-out\.log$/.test(low) || /-error\.log$/.test(low) || /\.log$/.test(low))) {
          out.push(path.join(dir, n));
        }
      }
    } catch {}
  }
  return [...new Set(out)];
}

function parseTs(line) {
  const m = line.match(/\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\]/);
  if (!m) return null;
  const t = Date.parse(m[1]);
  return Number.isNaN(t) ? null : t;
}

function parseMint(line) {
  const m = line.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/);
  return m ? m[0] : null;
}

function parseLine(line) {
  if (!line) return null;
  const ts = parseTs(line);
  if (!ts) return null;
  const mint = parseMint(line);

  const low = line.toLowerCase();

  // BUY confirmations
  if (low.includes(' bought ') || low.includes('buy confirmed') || low.includes('test-mode buy sent')) {
    let via = 'unknown';
    const m = line.match(/via ([A-Za-z\-]+)/);
    if (m) via = m[1];
    return { ts, status: 'bought', reason: 'BUY_CONFIRMED', via, mint };
  }

  // Give up
  if (low.includes('gave up on') || low.includes('give_up')) {
    return { ts, status: 'failed', reason: 'GIVE_UP', via: '', mint };
  }

  // NOT_TRADABLE probes/rejects
  if (low.includes('not tradable') || low.includes('not_tradable')) {
    return { ts, status: 'retry', reason: 'NOT_TRADABLE', via: '', mint };
  }

  // LP below threshold skips
  if (low.includes('skipping until lp') || low.includes('lp below threshold')) {
    return { ts, status: 'skipped', reason: 'LP_BELOW_THRESHOLD', via: '', mint };
  }

  // Rate limits
  if (low.includes('rate limit') || low.includes('429')) {
    return { ts, status: 'retry', reason: 'RATE_LIMIT', via: '', mint };
  }

  // Fallback: ignore
  return null;
}

function summarize(arr) {
  const seenMints = new Set(arr.map(a => a.mint).filter(Boolean));
  const buys = arr.filter(a => a.status === 'bought');
  const notTradable = arr.filter(a => /NOT_TRADABLE/.test(a.reason)).length;
  const rateLimits  = arr.filter(a => /RATE_LIMIT/.test(a.reason)).length;

  const byVia = {};
  for (const b of buys) {
    const key = (b.via || 'unknown').toLowerCase();
    byVia[key] = (byVia[key] || 0) + 1;
  }

  const firstByMint = new Map();
  const firstBuyByMint = new Map();
  for (const a of arr) {
    if (a.mint && !firstByMint.has(a.mint)) firstByMint.set(a.mint, a.ts);
    if (a.mint && a.status === 'bought' && !firstBuyByMint.has(a.mint)) firstBuyByMint.set(a.mint, a.ts);
  }
  const ttb = [];
  for (const [mint, t0] of firstByMint) {
    const tb = firstBuyByMint.get(mint);
    if (t0 && tb && tb >= t0) ttb.push(tb - t0);
  }
  ttb.sort((a,b)=>a-b);
  const medTtbMs = ttb.length ? ttb[Math.floor(ttb.length/2)] : null;

  return {
    totalRecords: arr.length,
    uniqueMints: seenMints.size,
    buys: buys.length,
    convPerMint: seenMints.size ? buys.length / seenMints.size : 0,
    via: byVia,
    notTradable,
    rateLimits,
    medTtbMs,
  };
}

function printReport(A, B, days) {
  const fmtPct = x => (x*100).toFixed(1) + '%';
  const fmtMs = ms => ms == null ? '—' :
    (ms < 60000 ? `${Math.round(ms/1000)}s` :
     ms < 3600000 ? `${(ms/60000).toFixed(1)}m` :
     `${(ms/3600000).toFixed(2)}h`);

  function delta(a,b){
    if (a == null || b == null) return '—';
    const d = a - b;
    const sign = d > 0 ? '▲' : d < 0 ? '▼' : '▶';
    const pct = (typeof a === 'number' && typeof b === 'number' && Math.abs(b) > 1e-9)
      ? `${((d/Math.max(1e-9,b))*100).toFixed(1)}%` : String(d);
    return `${sign} ${pct}`;
  }
  const line = (k, a, b, fmt=(x)=>String(x)) =>
    `${k.padEnd(22)} ${fmt(a).padStart(12)}  ${fmt(b).padStart(12)}  ${delta(a,b).padStart(10)}`;

  console.log(`\n=== Performance: last ${days}d (A) vs prior ${days}d (B) ===\n`);
  console.log('Metric'.padEnd(22), 'A (recent)'.padStart(12), 'B (prior)'.padStart(14), 'Δ'.padStart(12));
  console.log('-'.repeat(64));
  console.log(line('Records', A.totalRecords, B.totalRecords));
  console.log(line('Unique mints', A.uniqueMints, B.uniqueMints));
  console.log(line('Buys', A.buys, B.buys));
  console.log(line('Conv / mint', A.convPerMint, B.convPerMint, fmtPct));
  console.log(line('NOT_TRADABLE', A.notTradable, B.notTradable));
  console.log(line('Rate limits', A.rateLimits, B.rateLimits));
  console.log(line('Median time→buy', A.medTtbMs, B.medTtbMs, fmtMs));
  console.log('\nBuys by venue (recent):');
  for (const [k,v] of Object.entries(A.via).sort((a,b)=>b[1]-a[1])) console.log(`  - ${k}: ${v}`);
}
