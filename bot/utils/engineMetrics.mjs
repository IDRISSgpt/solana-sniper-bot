// File: bot/utils/engineMetrics.mjs
// Lightweight JSONL metrics for the Jito engine path.
// Non-breaking: same class name + methods (record/getSummary/printSummary/saveSummary).

import * as env from './env.mjs';
import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import path from 'path';
import os from 'os';

// Prefer ROOT from env.mjs if exported; fall back to cwd()
const ROOT = env?.ROOT || process.cwd();

const DEFAULT_DIR =
  process.env.ENGINE_METRICS_LOG_DIR ||
  process.env.TELEMETRY_DIR ||
  path.join(ROOT, 'data', 'telemetry');

function ensureDir(p) {
  try { fs.mkdirSync(p, { recursive: true }); } catch {}
}
ensureDir(DEFAULT_DIR);

const MAX_INMEM_RECORDS = Math.max(50, Number(process.env.ENGINE_METRICS_MAX_RECORDS ?? 500));
const MAX_STR = Math.max(200, Number(process.env.ENGINE_METRICS_MAX_STR ?? 1500));
const DISABLED = String(process.env.ENGINE_METRICS_DISABLE ?? 'false') === 'true';

const isoDay = () => new Date().toISOString().slice(0, 10);
const nowIso = () => new Date().toISOString();

// Safer shortener: never tries to JSON.parse truncated strings.
// For large objects, store a compact preview instead of gigantic payloads.
function shortify(value) {
  try {
    if (value == null) return null;
    if (typeof value === 'string') {
      return value.length > MAX_STR ? value.slice(0, MAX_STR) + '…' : value;
    }
    if (typeof value === 'number' || typeof value === 'boolean') return value;

    // Objects/arrays: preview if too large
    const s = JSON.stringify(value);
    if (s.length > MAX_STR) {
      return { _clipped: true, preview: s.slice(0, MAX_STR) + '…' };
    }
    return value; // small enough to keep structure
  } catch {
    const s = String(value);
    return s.length > MAX_STR ? s.slice(0, MAX_STR) + '…' : s;
  }
}

export class EngineMetrics {
  constructor(name = 'engine-pilot') {
    this.name = name;
    this.startTs = Date.now();
    this.day = isoDay();
    this.attempts = 0;
    this.success = 0;
    this.fail = 0;
    this.statusCounts = {}; // status -> count
    this.errors = {};       // errMsg -> count
    this.latencies = [];    // ms (capped to MAX_INMEM_RECORDS)
    this.records = [];      // capped, for summary printing
    this.dir = DEFAULT_DIR;
    this.logPath = path.join(this.dir, `${this.name}-${this.day}.jsonl`);
  }

  _rollIfNewDay() {
    const d = isoDay();
    if (d !== this.day) {
      this.day = d;
      this.logPath = path.join(this.dir, `${this.name}-${this.day}.jsonl`);
    }
  }

  _appendToFile(obj) {
    if (DISABLED) return;
    try {
      ensureDir(this.dir);
      fs.appendFileSync(this.logPath, JSON.stringify(obj) + os.EOL);
    } catch (e) {
      console.warn('[engineMetrics] failed to append log', e?.message || e);
    }
  }

  record({ attempt, status, ok, startMs, endMs, body, error, extra = {} }) {
    this._rollIfNewDay();

    this.attempts += 1;
    const latency = (endMs && startMs) ? Math.max(0, endMs - startMs) : null;
    if (latency !== null) {
      this.latencies.push(latency);
      if (this.latencies.length > MAX_INMEM_RECORDS) this.latencies.shift(); // cap memory
    }

    if (ok) this.success += 1;
    else this.fail += 1;

    const st = status == null ? 'no-status' : String(status);
    this.statusCounts[st] = (this.statusCounts[st] || 0) + 1;

    if (error) {
      const key = typeof error === 'string'
        ? error.slice(0, 200)
        : (error.message || JSON.stringify(error)).slice(0, 200);
      this.errors[key] = (this.errors[key] || 0) + 1;
    }

    const rec = {
      ts: nowIso(),
      host: os.hostname(),
      pid: process.pid,
      name: this.name,
      attempt,
      status,
      ok: Boolean(ok),
      latency,
      body: shortify(body),
      error: error ? (typeof error === 'string'
        ? shortify(error)
        : shortify(error.message || String(error))) : null,
      extra: shortify(extra),
    };

    this.records.push(rec);
    if (this.records.length > MAX_INMEM_RECORDS) this.records.shift();

    // append immediately as newline-delimited JSON
    this._appendToFile(rec);
  }

  percentile(p) {
    if (!this.latencies.length) return null;
    const a = [...this.latencies].sort((x, y) => x - y);
    const idx = Math.min(a.length - 1, Math.max(0, Math.round((p / 100) * (a.length - 1))));
    return a[idx];
  }

  getSummary() {
    const mean = this.latencies.length
      ? (this.latencies.reduce((s, x) => s + x, 0) / this.latencies.length)
      : null;
    return {
      name: this.name,
      host: os.hostname(),
      pid: process.pid,
      started: new Date(this.startTs).toISOString(),
      attempts: this.attempts,
      success: this.success,
      fail: this.fail,
      statusCounts: this.statusCounts,
      errors: this.errors,
      latencies: {
        mean: mean == null ? null : Math.round(mean),
        p50: this.percentile(50),
        p90: this.percentile(90),
        p99: this.percentile(99),
        samples: this.latencies.length,
      },
      logPath: this.logPath,
      generatedAt: nowIso(),
    };
  }

  printSummary() {
    const s = this.getSummary();
    const lat = s.latencies;
    console.log('--- Engine Metrics Summary ---');
    console.log(`name: ${s.name}  host: ${s.host}  pid: ${s.pid}`);
    console.log(`attempts: ${s.attempts}  success:${s.success}  fail:${s.fail}`);
    console.log('statusCounts:', s.statusCounts);
    console.log('errors (top):', Object.entries(s.errors).slice(0, 10));
    console.log('latency ms:', lat ? {
      mean: lat.mean, p50: lat.p50, p90: lat.p90, p99: lat.p99, samples: lat.samples,
    } : null);
    console.log(`log file: ${s.logPath}`);
    return s;
  }

  saveSummary() {
    const s = this.getSummary();
    const summaryPath = this.logPath.replace(/\.jsonl$/, '.summary.json');
    try {
      ensureDir(path.dirname(summaryPath));
      fs.writeFileSync(summaryPath, JSON.stringify(s, null, 2));
    } catch (e) {
      console.warn('[engineMetrics] failed to write summary', e?.message || e);
    }
    return summaryPath;
  }
}

export default EngineMetrics;
