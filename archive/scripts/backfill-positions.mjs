// Seed positions.open.json from on-chain token balances (Tokenkeg + Token2022).
// This does NOT write buy events; it just populates the open-positions snapshot
// so holdings, dashboard, and autosell have visibility immediately.

import 'dotenv/config';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { Connection, PublicKey, clusterApiUrl } from '@solana/web3.js';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const OPEN_PATH = path.join(DATA_DIR, 'positions.open.json');

function nowIso() { return new Date().toISOString(); }
async function ensureDir() { await fsp.mkdir(DATA_DIR, { recursive: true }); }
async function atomicWriteJSON(file, obj) {
  const tmp = file + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 2));
  await fsp.rename(tmp, file);
}

async function getConnection() {
  try {
    const { getPrimaryConnection } = await import('../bot/utils/rpcRouter.mjs');
    return getPrimaryConnection('confirmed');
  } catch {
    const url = process.env.RPC_URL || clusterApiUrl('mainnet-beta');
    return new Connection(url, 'confirmed');
  }
}

async function getOwner() {
  try {
    const { getKeypair } = await import('../bot/utils/wallet.mjs');
    return getKeypair().publicKey;
  } catch (e) {
    throw new Error('Failed to load wallet keypair: ' + (e?.message || e));
  }
}

function uiFromParsed(info) {
  try {
    const ta = info?.tokenAmount;
    const amt = Number(ta?.amount || 0);
    const dec = Number(ta?.decimals || 0);
    return dec >= 0 ? (amt / 10 ** dec) : 0;
  } catch { return 0; }
}

async function scanProgram(conn, owner, programId) {
  try {
    const res = await conn.getParsedTokenAccountsByOwner(owner, { programId }, 'confirmed');
    return res.value
      .map(a => a?.account?.data?.parsed?.info)
      .filter(Boolean)
      .map(info => ({ mint: info?.mint, ui: uiFromParsed(info) }))
      .filter(x => x.mint && x.ui > 0);
  } catch (e) {
    return [];
  }
}

async function alreadySeeded() {
  try {
    const txt = fs.readFileSync(OPEN_PATH, 'utf8') || '[]';
    const arr = JSON.parse(txt);
    return Array.isArray(arr) && arr.length > 0;
  } catch { return false; }
}

async function main() {
  await ensureDir();
  if (await alreadySeeded()) {
    console.log('[backfill] positions.open.json already populated — skipping.');
    return;
  }

  const conn = await getConnection();
  const owner = await getOwner();

  const TOKENKEG = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
  const TOKEN2022 = (() => {
    try { return new PublicKey(process.env.TOKEN_2022 || 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'); }
    catch { return new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'); }
  })();

  const [a, b] = await Promise.all([
    scanProgram(conn, owner, TOKENKEG),
    scanProgram(conn, owner, TOKEN2022),
  ]);

  // Merge by mint, sum ui (rare but safe), drop base tokens (SOL/WSOL proxies not here)
  const map = new Map();
  for (const row of [...a, ...b]) {
    const prev = map.get(row.mint) || 0;
    map.set(row.mint, prev + row.ui);
  }

  const now = nowIso();
  const snapshot = [...map.entries()].map(([mint, ui]) => ({
    mint,
    qty: ui,           // token units
    costSol: 0,        // unknown historical cost; autosell can still work on % moves
    avgPriceSol: null, // unknown; future buys will set this properly
    firstAt: now,
    lastBuyAt: now,
    lastSig: null,
    venue: 'backfill',
  }));

  await atomicWriteJSON(OPEN_PATH, snapshot);
  console.log(`[backfill] Wrote ${snapshot.length} open positions → ${OPEN_PATH}`);
}

main().catch((e) => {
  console.error('[backfill] error:', e?.message || e);
  process.exit(1);
});
