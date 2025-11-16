// scripts/429-report.mjs
// Summarize the req-meter JSON (single file or many). Usage:
//   node scripts/429-report.mjs            # auto find
//   node scripts/429-report.mjs /abs/path/to/req-meter.json
//   node scripts/429-report.mjs data/metrics

import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const ROOT       = path.resolve(__dirname, '..');

const arg = process.argv[2]?.trim();
const envFile = process.env.METER_FILE && String(process.env.METER_FILE).trim();

const DEFAULTS = [
  envFile ? path.resolve(envFile) : null,
  path.join(ROOT, 'data/metrics/req-meter.json'),
  path.resolve('data/metrics/req-meter.json'),
].filter(Boolean);

(async () => {
  const targets = await resolveTargets(arg);
  if (!targets.length) {
    console.error('❌ Meter file not found. Tried:\n  ' + DEFAULTS.join('\n  '));
    process.exit(1);
  }

  const agg = { total: 0, errors: 0, byHost: {} };
  for (const f of targets) {
    try {
      const json = JSON.parse(await fsp.readFile(f, 'utf8'));
      merge(agg, json);
    } catch (e) {
      console.error(`⚠️  Failed to read ${f}:`, e?.message || e);
    }
  }

  printReport(agg, targets);
})().catch(e => {
  console.error('fatal:', e);
  process.exit(1);
});

async function resolveTargets(arg) {
  // explicit file or dir
  if (arg) {
    const full = path.resolve(arg);
    if (fs.existsSync(full)) {
      const stat = await fsp.stat(full);
      if (stat.isDirectory()) {
        return (await listJson(full)).filter(f => /req-meter/i.test(path.basename(f)));
      }
      return [full];
    }
  }
  // env/defaults
  for (const p of DEFAULTS) {
    if (p && fs.existsSync(p)) return [p];
  }
  // try directory scan fallback
  const dir = path.join(ROOT, 'data/metrics');
  if (fs.existsSync(dir)) {
    const files = (await listJson(dir)).filter(f => /req-meter/i.test(path.basename(f)));
    if (files.length) return files;
  }
  return [];
}

async function listJson(dir) {
  const ents = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  return ents.filter(e => e.isFile() && e.name.endsWith('.json')).map(e => path.join(dir, e.name));
}

function merge(agg, s) {
  agg.total  += Number(s.total || 0);
  agg.errors += Number(s.errors || 0);
  for (const [host, h] of Object.entries(s.byHost || {})) {
    const dst = (agg.byHost[host] ||= { total: 0, errors: 0, s429: 0, byPath: {} });
    dst.total  += Number(h.total || 0);
    dst.errors += Number(h.errors || 0);
    dst.s429   += Number(h.s429 || 0);
    for (const [p, pv] of Object.entries(h.byPath || {})) {
      const dp = (dst.byPath[p] ||= { total: 0, s429: 0, method: pv.method || 'GET', lastMs: 0 });
      dp.total += Number(pv.total || 0);
      dp.s429  += Number(pv.s429 || 0);
      dp.method = pv.method || dp.method;
      dp.lastMs = Number(pv.lastMs || dp.lastMs || 0);
    }
  }
}

function printReport(agg, files) {
  const hosts = Object.entries(agg.byHost).sort((a,b) => b[1].total - a[1].total);
  console.log(`\n== Request Meter Report ==`);
  console.log(`files: ${files.join(', ')}`);
  console.log(`total: ${agg.total}  errors: ${agg.errors}`);

  for (const [host, h] of hosts) {
    const pct429 = h.total ? ((h.s429 / h.total) * 100).toFixed(1) : '0.0';
    console.log(`\n• ${host}`);
    console.log(`  total=${h.total}  errors=${h.errors}  429=${h.s429} (${pct429}%)`);

    const top = Object.entries(h.byPath)
      .sort((a,b) => b[1].total - a[1].total)
      .slice(0, 8);
    for (const [p, v] of top) {
      const p429 = v.total ? ((v.s429 / v.total) * 100).toFixed(1) : '0.0';
      console.log(`   - ${v.method} ${p}  total=${v.total}  429=${v.s429} (${p429}%)  lastMs≈${v.lastMs}`);
    }
  }
  console.log('');
}
