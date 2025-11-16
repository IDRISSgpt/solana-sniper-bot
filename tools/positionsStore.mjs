// File: tools/positionsStore.mjs
// Durable positions store (JSON snapshot + NDJSON event log) with mint sanitation,
// parameter aliasing for compatibility, and on-chain reconciliation helpers.
//
// Patch highlights:
// - Atomic writes (tmp+rename) for snapshot file
// - Strict mint normalization with suffix stripping + sliding-window base58 scan
// - Back-compat aliases for inputs (amountSol, buyAmount, buyPrice, outAmountSol, sig, fraction)
// - Safer avg price math and epsilon handling on sells
// - RPC fallback respects ALLOW_PUBLIC_RPC (no accidental public RPC usage)
// - Added small utility helpers: getPosition, removePosition, clearAll, readEventsTail
// - No top-level `await` anywhere (plays nice in stricter runtimes)
// 🧩 PATCH: Added Telegram alert hooks (recordBuy / recordSell / reconcile*)
//           with HTML-safe summaries via globalThis.sendTelegramMessage()

import 'dotenv/config';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { PublicKey, Connection, clusterApiUrl } from '@solana/web3.js';

const DATA_DIR  = path.resolve(process.cwd(), 'data');
const OPEN_FILE = path.join(DATA_DIR, 'positions.open.json');
const LOG_FILE  = path.join(DATA_DIR, 'positions.ndjson');

/* -------------------- 🧩 PATCH Telegram helpers -------------------- */
function tgEscape(s = '') { return String(s).replace(/[<>&]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;'}[c])); }
function tgBold(s) { return `<b>${tgEscape(s)}</b>`; }
function tgCode(s) { return `<code>${tgEscape(s)}</code>`; }
function tgNotify(msg) {
  try {
    if (typeof globalThis.sendTelegramMessage === 'function') {
      globalThis.sendTelegramMessage(msg, { parse_mode: 'HTML' });
    }
  } catch {}
}
/* ------------------------------------------------------------------ */

function nowIso() { return new Date().toISOString(); }
function n(v, d = 0) { const x = Number(v); return Number.isFinite(x) ? x : d; }

async function ensureDir() { await fsp.mkdir(DATA_DIR, { recursive: true }); }

async function atomicWrite(file, txt) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, txt);
  await fsp.rename(tmp, file);
}

async function writeJSON(file, obj) {
  await ensureDir();
  await atomicWrite(file, JSON.stringify(obj ?? [], null, 2));
}

function readJSON(file, def = []) {
  try {
    if (!fs.existsSync(file)) return def;
    const txt = fs.readFileSync(file, 'utf8') || '';
    return JSON.parse(txt || '[]');
  } catch { return def; }
}

// async + robust: ensure directory exists; avoid sync I/O
async function appendEvent(ev) {
  try {
    await ensureDir();
    const line = JSON.stringify({ ts: nowIso(), ...ev }) + '\n';
    await fsp.appendFile(LOG_FILE, line);
  } catch {}
}

/* --------------------- Mint sanitation (very strict) --------------------- */
const KNOWN_SUFFIXES = ['pump', 'raydium', 'meteora', 'dlmm', 'orca', 'bonk', 'ubonk'];
const HARD_BLOCK = new Set([
  'So11111111111111111111111111111111111111112', // WSOL
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
]);

function sanitizeText(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim();
}
function stripKnownSuffixes(s) {
  let out = s;
  let changed = true;
  while (changed) {
    changed = false;
    for (const suf of KNOWN_SUFFIXES) {
      if (out.toLowerCase().endsWith(suf)) {
        out = out.slice(0, -suf.length);
        changed = true;
      }
    }
  }
  return out;
}
function isPk(s) { try { new PublicKey(s); return true; } catch { return false; } }

/**
 * normalizeMint: returns a clean base58 mint or null.
 */
export function normalizeMint(input) {
  if (input == null) return null;
  const cleaned = sanitizeText(input);
  if (cleaned && cleaned.length >= 32 && cleaned.length <= 44) {
    try {
      const pk = new PublicKey(cleaned);
      const base58 = pk.toBase58();
      if (!HARD_BLOCK.has(base58)) return base58;
    } catch {}
  }
  const runsRaw = cleaned.match(/[1-9A-HJ-NP-Za-km-z]+/g) || [];
  const runs = runsRaw.map(stripKnownSuffixes).filter(Boolean);
  for (const run of runs) {
    if (run.length >= 32 && run.length <= 44 && isPk(run) && !HARD_BLOCK.has(run)) return new PublicKey(run).toBase58();
    if (run.length > 44) {
      for (let L = 44; L >= 32; L--) {
        for (let i = 0; i + L <= run.length; i++) {
          const cand = run.slice(i, i + L);
          if (!HARD_BLOCK.has(cand) && isPk(cand)) return new PublicKey(cand).toBase58();
        }
      }
    }
  }
  return null;
}

/* ----------------------- Core load/save helpers -------------------------- */
function loadOpen() {
  const arr = readJSON(OPEN_FILE, []);
  return Array.isArray(arr) ? arr : [];
}
async function saveOpen(arr) { await writeJSON(OPEN_FILE, Array.isArray(arr) ? arr : []); }

function indexByMint(arr) {
  const m = new Map();
  for (const row of arr) if (row?.mint) m.set(row.mint, row);
  return m;
}

/* --------------------------- Public API ---------------------------------- */
export async function listOpen() {
  const arr = loadOpen().filter(x => x && x.mint);
  arr.sort((a, b) => String(b.lastBuyAt || '').localeCompare(String(a.lastBuyAt || '')));
  return arr.map(x => ({ ...x }));
}

export async function getPosition(mint) {
  const m = normalizeMint(mint);
  if (!m) return null;
  const arr = loadOpen();
  const map = indexByMint(arr);
  const row = map.get(m);
  return row ? { ...row } : null;
}

/* --------------------------- recordBuy ----------------------------------- */
export async function recordBuy({
  mint, buySol, qtyTokens, txid, venue,
  amountSol, buyAmount, buyPrice, sig, amountTokens,
} = {}) {
  const m = normalizeMint(mint);
  if (!m) throw new Error('recordBuy: invalid mint input');

  const costSol = n(buySol, n(amountSol, n(buyAmount, n(buyPrice, 0))));
  const qty = n(qtyTokens, n(amountTokens, 0));

  const arr = loadOpen();
  const map = indexByMint(arr);
  const now = nowIso();

  const row = map.get(m) || {
    mint: m, qty: 0, costSol: 0, avgPriceSol: null,
    firstAt: now, lastBuyAt: now, lastSig: null, venue: venue || 'unknown',
  };

  row.costSol = n(row.costSol, 0) + costSol;
  if (qty > 0) row.qty = n(row.qty, 0) + qty;
  row.lastBuyAt = now;
  if (txid || sig) row.lastSig = txid || sig;
  if (venue) row.venue = venue;
  if (n(row.qty, 0) > 0) row.avgPriceSol = row.costSol / row.qty;

  if (!map.has(m)) arr.push(row);
  await saveOpen(arr);
  appendEvent({ type: 'buy', mint: m, buySol: costSol, qty, txid: txid || sig, venue });

  // 🧩 PATCH — Telegram alert
  tgNotify(`💰 ${tgBold('BUY')}<br>${tgBold('Mint')}: ${tgCode(m)}<br>${tgBold('Cost')}: ${costSol.toFixed(4)} SOL<br>${tgBold('Qty')}: ${qty.toFixed(2)} tokens<br>${tgBold('Venue')}: ${tgEscape(venue || 'unknown')}${txid ? `<br>${tgBold('Tx')}: <a href="https://solscan.io/tx/${txid}">${tgCode(txid.slice(0,8))}…</a>` : ''}`);

  return row;
}

/* --------------------------- recordSell ---------------------------------- */
export async function recordSell({
  mint, sellFraction = 1, outSol = 0, txid, venue,
  fraction, amountSol, outAmountSol, sig,
} = {}) {
  const m = normalizeMint(mint);
  if (!m) throw new Error('recordSell: invalid mint input');

  const arr = loadOpen();
  const map = indexByMint(arr);
  const row = map.get(m);
  if (!row) return null;

  const frac = Math.max(0, Math.min(1, n(sellFraction, n(fraction, 1))));
  const soldQty = n(row.qty, 0) * frac;
  const costShare = n(row.costSol, 0) * frac;
  row.qty = Math.max(0, n(row.qty, 0) - soldQty);
  row.costSol = Math.max(0, n(row.costSol, 0) - costShare);
  row.avgPriceSol = n(row.qty, 0) > 0 ? (row.costSol / row.qty) : null;
  if (txid || sig) row.lastSig = txid || sig;
  if (venue) row.venue = venue || row.venue;

  const realizedSol = n(outSol, n(amountSol, n(outAmountSol, 0)));
  const EPS = 1e-12;
  if (row.qty <= EPS) {
    const out = arr.filter(x => x.mint !== m);
    await saveOpen(out);
  } else {
    await saveOpen(arr);
  }
  appendEvent({ type: 'sell', mint: m, fraction: frac, outSol: realizedSol, txid: txid || sig, venue });

  // 🧩 PATCH — Telegram alert
  tgNotify(`📉 ${tgBold('SELL')}<br>${tgBold('Mint')}: ${tgCode(m)}<br>${tgBold('Fraction')}: ${(frac*100).toFixed(1)} %<br>${tgBold('Proceeds')}: ${realizedSol.toFixed(4)} SOL<br>${tgBold('Venue')}: ${tgEscape(venue || 'unknown')}${txid ? `<br>${tgBold('Tx')}: <a href="https://solscan.io/tx/${txid}">${tgCode(txid.slice(0,8))}…</a>` : ''}`);

  return true;
}

/* --------------------------- setQty / remove / clear ---------------------- */
export async function setQty({ mint, qtyTokens }) {
  const m = normalizeMint(mint);
  if (!m) throw new Error('setQty: invalid mint input');
  const arr = loadOpen();
  const map = indexByMint(arr);
  const row = map.get(m);
  if (!row) return null;
  row.qty = Math.max(0, n(qtyTokens, 0));
  row.avgPriceSol = n(row.qty, 0) > 0 ? (n(row.costSol, 0) / row.qty) : null;
  await saveOpen(arr);
  appendEvent({ type: 'reconcile_qty', mint: m, qty: row.qty });
  return row;
}

export async function removePosition({ mint }) {
  const m = normalizeMint(mint);
  if (!m) return false;
  const before = loadOpen();
  const out = before.filter(x => x?.mint !== m);
  const changed = out.length !== before.length;
  if (changed) await saveOpen(out);
  if (changed) appendEvent({ type: 'remove', mint: m });
  return changed;
}

export async function clearAll() {
  await saveOpen([]);
  appendEvent({ type: 'clear_all' });
  tgNotify(`🧹 ${tgBold('Positions cleared')} (snapshot wiped, event log kept)`);
  return true;
}

/* --------------------------- On-chain reconciliation ---------------------- */
async function getConnection() {
  try {
    const mod = await import('../bot/utils/rpcRouter.mjs');
    const getPrimaryConnection = mod.getPrimaryConnection || mod.default?.getPrimaryConnection;
    if (typeof getPrimaryConnection === 'function') return getPrimaryConnection('confirmed');
    if (mod.rpc?.getPrimaryConnection) return mod.rpc.getPrimaryConnection('confirmed');
  } catch {}
  const allowPublic = String(process.env.ALLOW_PUBLIC_RPC ?? 'false') === 'true';
  const url = process.env.RPC_URL || (allowPublic ? clusterApiUrl('mainnet-beta') : '');
  if (!url) throw new Error('positionsStore: No RPC_URL and public RPC disabled (set ALLOW_PUBLIC_RPC=true).');
  return new Connection(url, 'confirmed');
}
async function getOwnerPk() {
  try {
    const mod = await import('../bot/utils/wallet.mjs');
    const getKeypair = mod.getKeypair || mod.default?.getKeypair || mod.default;
    if (typeof getKeypair !== 'function') throw new Error('getKeypair not found');
    return getKeypair().publicKey;
  } catch (e) {
    throw new Error('positionsStore: failed to load wallet keypair: ' + (e?.message || e));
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

export async function fetchUiBalanceForMint(mint) {
  const m = normalizeMint(mint);
  if (!m) return 0;
  const conn = await getConnection();
  const owner = await getOwnerPk();
  const mintPk = new PublicKey(m);

  const TOKENKEG = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
  const TOKEN2022 = (() => {
    try { return new PublicKey(process.env.TOKEN_2022 || 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'); }
    catch { return new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'); }
  })();

  let total = 0;
  try {
    const res = await conn.getParsedTokenAccountsByOwner(owner, { mint: mintPk }, 'confirmed');
    for (const a of res.value) total += uiFromParsed(a?.account?.data?.parsed?.info);
  } catch {}
  if (total === 0) {
    for (const programId of [TOKENKEG, TOKEN2022]) {
      try {
        const res = await conn.getParsedTokenAccountsByOwner(owner, { programId }, 'confirmed');
        for (const a of res.value) {
          const info = a?.account?.data?.parsed?.info;
          if (info?.mint === m) total += uiFromParsed(info);
        }
      } catch {}
    }
  }
  return total;
}

export async function reconcileMint(mint) {
  const m = normalizeMint(mint);
  if (!m) throw new Error('reconcileMint: invalid mint input');
  const qty = await fetchUiBalanceForMint(m);
  await setQty({ mint: m, qtyTokens: qty });
  tgNotify(`🔄 ${tgBold('Reconciled')} ${tgCode(m)} — qty = ${qty.toFixed(4)}`);
  return qty;
}

export async function reconcileAll() {
  const arr = loadOpen();
  if (!arr.length) return 0;
  const merged = new Map();
  for (const row of arr) {
    const m = normalizeMint(row?.mint);
    if (!m) continue;
    const prev = merged.get(m) || {
      mint: m, qty: 0, costSol: 0, avgPriceSol: null,
      firstAt: row.firstAt || nowIso(), lastBuyAt: row.lastBuyAt || nowIso(),
      lastSig: row.lastSig || null, venue: row.venue || 'unknown',
    };
    prev.qty += Math.max(0, n(row.qty, 0));
    prev.costSol += Math.max(0, n(row.costSol, 0));
    prev.lastBuyAt = (prev.lastBuyAt && row.lastBuyAt)
      ? (String(prev.lastBuyAt).localeCompare(String(row.lastBuyAt)) >= 0 ? prev.lastBuyAt : row.lastBuyAt)
      : (prev.lastBuyAt || row.lastBuyAt || nowIso());
    prev.firstAt = (prev.firstAt && row.firstAt)
      ? (String(prev.firstAt).localeCompare(String(row.firstAt)) <= 0 ? prev.firstAt : row.firstAt)
      : (prev.firstAt || row.firstAt || nowIso());
    prev.lastSig = row.lastSig || prev.lastSig;
    prev.venue = row.venue || prev.venue;
    merged.set(m, prev);
  }
  for (const [m, row] of merged) {
    if (!(row.qty > 0)) {
      const q = await fetchUiBalanceForMint(m).catch(() => 0);
      row.qty = Math.max(0, q);
    }
    row.avgPriceSol = row.qty > 0 ? (row.costSol / row.qty) : null;
  }

  const out = [...merged.values()].filter(r => r.qty > 0 || r.costSol > 0);
  await saveOpen(out);

  // 🧩 PATCH — Telegram summary after bulk reconciliation
  tgNotify(`🔄 ${tgBold('Reconciled All')} — ${out.length} active positions retained`);
  return out.length;
}

/* -------------------------- NDJSON log helpers --------------------------- */
export async function readEventsTail(nLines = 100) {
  try {
    const buf = await fsp.readFile(LOG_FILE, 'utf8');
    const lines = buf.trimEnd().split('\n');
    const tail = lines.slice(-Math.max(1, Math.min(nLines, 5000)));
    return tail
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}

/* -------------------------- default export ------------------------------- */
export default {
  normalizeMint,
  listOpen,
  getPosition,
  recordBuy,
  recordSell,
  setQty,
  removePosition,
  clearAll,
  fetchUiBalanceForMint,
  reconcileMint,
  reconcileAll,
  readEventsTail,
};

