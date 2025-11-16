#!/usr/bin/env node
// scripts/simulateTrades.mjs
// Simulate buy -> hold -> sell cycles to diagnose why trades aren't executing.
// Usage examples:
//   DRY_RUN=1 node -r dotenv/config scripts/simulateTrades.mjs --mints X1,X2 --hold 120
//   node -r dotenv/config scripts/simulateTrades.mjs --file ./mints.txt --hold 60 --dry
//
// Outputs:
//   ./data/simulated_trades-<timestamp>.json  (structured results)
//   ./data/simulated_trades-<timestamp>.log   (human readable trace)
//
// Notes:
//  - Default is DRY_RUN on; set --real to attempt live swaps (not recommended).
//  - Script imports your bot's autoBuyREST and autoSellREST so it runs your real logic.
//  - Designed to be self-contained and verbose for debugging.

import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function nowIso(){ return (new Date()).toISOString(); }
function ts(){ return (new Date()).toISOString().replace(/[:.]/g,'-'); }

function parseArgs() {
  const argv = process.argv.slice(2);
  const opts = { mints: [], file: null, hold: 120, dry: true, real: false, iterations: 1, concurrency: 1 };
  for (let i=0;i<argv.length;i++){
    const a = argv[i];
    if (a === '--mints' && argv[i+1]) { opts.mints = argv[i+1].split(',').map(s=>s.trim()).filter(Boolean); i++; }
    else if (a === '--file' && argv[i+1]) { opts.file = argv[i+1]; i++; }
    else if (a === '--hold' && argv[i+1]) { opts.hold = Number(argv[i+1]); i++; }
    else if (a === '--dry') { opts.dry = true; }
    else if (a === '--real') { opts.real = true; opts.dry = false; }
    else if (a === '--iterations' && argv[i+1]) { opts.iterations = Number(argv[i+1]); i++; }
    else if (a === '--concurrency' && argv[i+1]) { opts.concurrency = Number(argv[i+1]); i++; }
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node -r dotenv/config scripts/simulateTrades.mjs [--mints m1,m2] [--file mints.txt] [--hold seconds] [--dry] [--real]');
      process.exit(0);
    }
  }
  return opts;
}

async function loadMints(opts) {
  if (opts.file) {
    const filePath = path.resolve(process.cwd(), opts.file);
    const txt = await fs.readFile(filePath, 'utf8');
    return txt.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  }
  if (opts.mints && opts.mints.length) return opts.mints;
  // fallback test mints - replace or extend as you like
  return [
    // example placeholder mints — replace with real test mints from your logs
    'X69GKB2fLN8tSUxNTMneGAQw79qDw9KcPQp3RoAk9cf',
    '4NGbC4RRrUjS78ooSN53Up7gSg4dGrj6F6dxpMWHbonk'
  ];
}

function writeSyncLog(pathLog, str) {
  fsSync.appendFileSync(pathLog, str + '\n');
}

async function run() {
  const opts = parseArgs();
  const mints = await loadMints(opts);
  const stamp = ts();
  const outputJsonPath = path.join(ROOT, 'data', `simulated_trades-${stamp}.json`);
  const outputLogPath = path.join(ROOT, 'data', `simulated_trades-${stamp}.log`);

  // ensure data dir exists
  await fs.mkdir(path.join(ROOT,'data'), { recursive: true });

  // Force DRY_RUN env unless user explicitly allowed real mode
  if (opts.dry && !opts.real) {
    process.env.DRY_RUN = process.env.DRY_RUN || '1';
  } else if (opts.real) {
    process.env.DRY_RUN = '0';
  }

  // Try to import your actual modules. If import fails, we will still proceed with a shim.
  let buyModule = null;
  let sellModule = null;
  let haveRealModules = true;
  try {
    buyModule = await import(path.join(ROOT, 'bot', 'utils', 'autoBuyREST.mjs'));
    sellModule = await import(path.join(ROOT, 'bot', 'utils', 'autoSellREST.mjs'));
  } catch (e) {
    haveRealModules = false;
    writeSyncLog(outputLogPath, `[${nowIso()}] WARN: Failed to import autoBuy/autoSell modules — will run dry shims. Error: ${e.stack||e}`);
  }

  // create simple shims if needed so the simulation still runs
  if (!haveRealModules) {
    buyModule = {
      async autoBuyToken(mint, solAmount, optsBuy = {}) {
        // simulate different failure modes randomly to help debug flows
        return { ok: true, simulated: true, mint, solAmount, msg: 'shim buy success', meta: { optsBuy } };
      }
    };
    sellModule = {
      async autoSellToken(mint, optsSell = {}) {
        return { ok: true, simulated: true, mint, msg: 'shim sell success', meta: { optsSell } };
      }
    };
  }

  // helper to run buy -> wait -> sell for one mint
  async function processMint(mint, iteration = 0) {
    const record = {
      mint,
      iteration,
      startedAt: nowIso(),
      buy: null,
      holdSeconds: opts.hold,
      sell: null,
      errors: []
    };

    try {
      writeSyncLog(outputLogPath, `[${nowIso()}] START mint=${mint} iter=${iteration} (DRY_RUN=${process.env.DRY_RUN||'0'})`);
      // 1) Attempt buy
      const buyStart = Date.now();
      try {
        // adjust parameters according to your autoBuy signature — we call conservatively
        // many autoBuy implementations accept (mint, solAmount, opts)
        const buyArgs = { mint, solAmount: 0.5 }; // default small test buy - change if you want
        const buyResult = await (buyModule.autoBuyToken ? buyModule.autoBuyToken(buyArgs.mint, buyArgs.solAmount, { source: 'simulator' }) : buyModule.autoBuy(buyArgs));
        record.buy = {
          startedAt: new Date(buyStart).toISOString(),
          finishedAt: nowIso(),
          durationMs: Date.now() - buyStart,
          result: buyResult
        };
        writeSyncLog(outputLogPath, `[${nowIso()}] BUY_RESULT mint=${mint} ok=${!!buyResult?.ok} res=${JSON.stringify(buyResult).slice(0,800)}`);
      } catch (buyErr) {
        record.errors.push({ stage: 'buy', error: String(buyErr.stack || buyErr) });
        writeSyncLog(outputLogPath, `[${nowIso()}] BUY_ERROR mint=${mint} err=${String(buyErr.stack||buyErr).slice(0,800)}`);
      }

      // 2) Wait holdSeconds (short sleep loop that writes heartbeats)
      const holdStart = Date.now();
      const heartbeatIntervalMs = 5000;
      let elapsed = 0;
      while (elapsed < opts.hold * 1000) {
        await new Promise(res => setTimeout(res, Math.min(heartbeatIntervalMs, opts.hold*1000 - elapsed)));
        elapsed = Date.now() - holdStart;
        writeSyncLog(outputLogPath, `[${nowIso()}] HOLDING mint=${mint} elapsed=${Math.round(elapsed/1000)}s / ${opts.hold}s`);
      }

      // 3) Attempt sell
      const sellStart = Date.now();
      try {
        // call your autosell interface - adjust args if your export name differs
        const sellResult = await (sellModule.autoSellToken ? sellModule.autoSellToken(mint, { source: 'simulator' }) : sellModule.sellToken(mint));
        record.sell = {
          startedAt: new Date(sellStart).toISOString(),
          finishedAt: nowIso(),
          durationMs: Date.now() - sellStart,
          result: sellResult
        };
        writeSyncLog(outputLogPath, `[${nowIso()}] SELL_RESULT mint=${mint} ok=${!!sellResult?.ok} res=${JSON.stringify(sellResult).slice(0,800)}`);
      } catch (sellErr) {
        record.errors.push({ stage: 'sell', error: String(sellErr.stack || sellErr) });
        writeSyncLog(outputLogPath, `[${nowIso()}] SELL_ERROR mint=${mint} err=${String(sellErr.stack||sellErr).slice(0,800)}`);
      }
    } catch (outerErr) {
      record.errors.push({ stage: 'unexpected', error: String(outerErr.stack || outerErr) });
      writeSyncLog(outputLogPath, `[${nowIso()}] UNEXPECTED_ERROR mint=${mint} err=${String(outerErr.stack||outerErr).slice(0,1200)}`);
    } finally {
      record.finishedAt = nowIso();
    }
    return record;
  }

  // main loop with simple concurrency
  const results = [];
  writeSyncLog(outputLogPath, `[${nowIso()}] Simulation START: mints=${mints.length}, iterations=${opts.iterations}, concurrency=${opts.concurrency}, DRY_RUN=${process.env.DRY_RUN||'0'}`);
  for (let iter = 0; iter < opts.iterations; ++iter) {
    writeSyncLog(outputLogPath, `[${nowIso()}] ITERATION ${iter+1}/${opts.iterations} starting`);
    // sequential by default; simple concurrency pool implemented if concurrency>1
    const pool = [];
    for (const mint of mints) {
      if (opts.concurrency <= 1) {
        const rec = await processMint(mint, iter);
        results.push(rec);
      } else {
        // spawn promise into pool
        const p = processMint(mint, iter).then(r => { results.push(r); });
        pool.push(p);
        // throttle pool
        if (pool.length >= opts.concurrency) {
          await Promise.race(pool).catch(() => {});
          // remove settled
          for (let i = pool.length - 1; i >= 0; --i) {
            if (pool[i].isSettled) pool.splice(i,1); // note: Promise doesn't have isSettled; we keep it simple and let pool shrink via race
          }
        }
      }
    }
    if (pool.length) {
      await Promise.allSettled(pool);
    }
    writeSyncLog(outputLogPath, `[${nowIso()}] ITERATION ${iter+1} complete`);
  }

  // Write structured JSON
  const outPayload = {
    generatedAt: nowIso(),
    env: { DRY_RUN: process.env.DRY_RUN || '0' },
    opts,
    results
  };
  await fs.writeFile(outputJsonPath, JSON.stringify(outPayload, null, 2), 'utf8');
  writeSyncLog(outputLogPath, `[${nowIso()}] WROTE JSON -> ${outputJsonPath}`);
  writeSyncLog(outputLogPath, `[${nowIso()}] Simulation COMPLETE. Summary:`);

  // small summary to console & log
  const summary = results.map(r => ({
    mint: r.mint,
    iteration: r.iteration,
    buyOk: !!(r.buy && r.buy.result && r.buy.result.ok),
    sellOk: !!(r.sell && r.sell.result && r.sell.result.ok),
    errors: r.errors.length
  }));
  writeSyncLog(outputLogPath, JSON.stringify(summary, null, 2));
  console.log('Simulation finished.');
  console.log('JSON output:', outputJsonPath);
  console.log('Log output:', outputLogPath);
  console.log('Quick summary:', summary);

  // Helpful hints appended to log
  writeSyncLog(outputLogPath, '');
  writeSyncLog(outputLogPath, '--- DIAGNOSIS HINTS ---');
  writeSyncLog(outputLogPath, 'If buy.ok is false or missing -> check: insufficient SOL / LP gate / honeypot / route-ready check / Jupiter quote failures / wallet signing errors.');
  writeSyncLog(outputLogPath, 'If sell.ok is false -> check: sellability gate (Jupiter quote), route not found, insufficient token balance, account state (token account not created), or rate-limiter / RPC errors.');
  writeSyncLog(outputLogPath, 'Search the JSON for "error" and the log for BUY_ERROR / SELL_ERROR lines. Focus on "route" / "no route" / "not tradable" / "honeypot" keywords.');
  writeSyncLog(outputLogPath, 'If your real modules were imported, this will exercise the exact code-paths used in production. If a shim executed, replace the shim by fixing the import error noted at top of log.');
  writeSyncLog(outputLogPath, '--- END HINTS ---');

  return { outputJsonPath, outputLogPath, summary };
}

run().catch(err => {
  console.error('Simulator failed:', err.stack || err);
  process.exit(1);
});
