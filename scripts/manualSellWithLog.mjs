#!/usr/bin/env node
import 'dotenv/config';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const TRADES_PATH = path.join(DATA_DIR, 'trades.json');

// lazy JSON read/write that tolerates a missing file
async function readTrades() {
  try {
    const txt = await fs.readFile(TRADES_PATH, 'utf8');
    return JSON.parse(txt);
  } catch (e) {
    return [];
  }
}
async function writeTrades(arr) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(TRADES_PATH, JSON.stringify(arr, null, 2));
}

function nowTs() {
  const t = Date.now();
  return { timestamp: t, time: new Date(t).toISOString() };
}

async function main() {
  const [,, mint, fractionArg] = process.argv;
  if (!mint || !fractionArg) {
    console.error('Usage: node scripts/manualSellWithLog.mjs <MINT> <FRACTION>');
    process.exit(1);
  }
  const fraction = Number(fractionArg);
  if (!(fraction > 0 && fraction <= 1)) {
    console.error('FRACTION must be (0, 1]. Example: 0.01 for 1%');
    process.exit(1);
  }

  // Run the existing manualSell.mjs in DRY or LIVE based on env
  const DRY = String(process.env.DRY_RUN ?? '0') !== '0' ? '1' : '0';
  const REAL = String(process.env.REAL ?? '1') !== '0' ? '1' : '0';

  // We’ll import the same code path manualSell.mjs uses to execute and capture txid.
  // To avoid editing your current file, we call it as a child process and parse stdout.
  // If your manualSell prints “tx=<TXID>” lines on success (it does), we capture them.

  // Child process runner
  const { spawn } = await import('node:child_process');
  const args = ['scripts/manualSell.mjs', mint, String(fraction)];
  const env = { ...process.env, DRY_RUN: DRY, REAL };

  console.log(`[wrapper] invoking: DRY_RUN=${DRY} REAL=${REAL} node ${args.join(' ')}`);

  const txids = [];
  const child = spawn(process.execPath, args, { env });

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  child.stdout.on('data', (chunk) => {
    process.stdout.write(chunk);
    // Match lines like: "tx=59R3jUxQqgsmVY... via=Ultra"
    const m = chunk.match(/tx=([1-9A-HJ-NP-Za-km-z]{32,})/g) || [];
    for (const hit of m) {
      const tx = hit.split('=')[1];
      if (tx && !txids.includes(tx)) txids.push(tx);
    }
  });
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));

  const exitCode = await new Promise((res) => child.on('close', res));

  // DRY mode: nothing to log (manualSell already writes a DRYRUN row)
  if (DRY === '1') process.exit(exitCode);

  // Live mode: append sell rows for each captured txid
  if (exitCode === 0 && txids.length) {
    const trades = await readTrades();
    const { timestamp, time } = nowTs();
    for (const txid of txids) {
      trades.push({
        mint,
        type: 'sell',
        buyAmount: null,
        sellAmount: null,      // unknown here; autosell daemon fills this sometimes
        profit: null,
        txid,
        symbol: '',
        timestamp,
        time,
        feeBuyLamports: null,
        feeSellLamports: null,
        feeBuySol: 0,
        feeSellSol: 0,
        venue: 'Ultra',
        sellFraction: fraction,
        amountSol: null,
        feeLamports: null
      });
      console.log(`[wrapper] appended sell row for ${mint} tx=${txid}`);
    }
    await writeTrades(trades);
  } else {
    console.warn('[wrapper] no txid captured; nothing appended to trades.json');
  }

  process.exit(exitCode);
}

main().catch((e) => {
  console.error('[wrapper] fatal:', e);
  process.exit(1);
});
