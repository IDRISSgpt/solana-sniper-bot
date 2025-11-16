// File: bot/utils/holdings.mjs
// Unified holdings model (on-chain scan ↔ durable file ↔ trades/PnL) with DRY_RUN safety.
// - Preserves original structure, comments, and APIs.
// - Adds safe merge of three sources so autosell sees non-undefined qty/buy/current:
//     1) On-chain scan (authoritative balances; never blocks on Jupiter)
//     2) Durable snapshot (data/holdings.json)
//     3) PnL trades-derived context (buy amounts, timestamps, fees)
// - Keeps optional Jupiter quote path disabled by default here (estimates = 0)
//   to avoid introducing rate-limit noise in a core dependency.
//
// Public exports (unchanged + extended):
//   - getHoldings(): Promise<Array<{mint, symbol, name, amount, decimals, ...}>>   // array view
//   - getTokenBalanceLamports(mint): Promise<bigint>                               // exact base units
//   - getHoldingsMap(): Promise<Object>                                           // merged map keyed by mint (NEW)
//   - refreshHoldings(): Promise<Array<...>>                                      // force-rescan + persist (NEW)
//   - getSingleMintPosition(mint): Promise<Object|null>                           // one mint (NEW)
//
// Notes:
//   • Does NOT delete entries from data/holdings.json automatically; it refreshes/overwrites balances.
//   • If you want pruning of truly-zero/abandoned mints, do it from a separate maintenance script.
//   • All I/O is atomic and defensive to avoid corrupting JSON during crashes.

import { PublicKey } from '@solana/web3.js';

// ✅ Always load the root .env once (centralized loader)
import './env.mjs';

import fs from 'fs';
import path from 'path';

import { getKeypair } from './wallet.mjs';
import { getTrades, getBuyRecord } from './pnlTracker.mjs';
import * as rpc from './rpcRouter.mjs';

// Jupiter shared base + headers + safe URL builder (kept; quotes disabled by default here)
import { JUP_HEADERS, jupUrl } from './jupBase.mjs';

// Rate limiting / global Jupiter cooling flags & hooks (kept; not used by default here)
import { withJupQuotaForMint, jup429Hook } from './rateLimiters.mjs';
import pkg from '@metaplex-foundation/mpl-token-metadata';
const { PROGRAM_ID: METADATA_PROGRAM_ID, Metadata } = pkg;

/* -------------------------------- RPC ----------------------------------- */
const getConn = (commitment = 'confirmed') => {
  try {
    if (typeof rpc.getConnection === 'function') {
      try { return rpc.getConnection({ commitment }); } catch { try { return rpc.getConnection(commitment); } catch {} }
    }
    if (typeof rpc.getPrimaryConnection === 'function') {
      try { return rpc.getPrimaryConnection({ commitment }); } catch { try { return rpc.getPrimaryConnection(commitment); } catch {} }
    }
  } catch {}
  throw new Error('[holdings] No rpc.getConnection/getPrimaryConnection in rpcRouter.mjs');
};
const connection = getConn('confirmed');

/* -------------------------- Constants / Env ------------------------------ */
const TOKEN_2019 = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const TOKEN_2022 = (() => {
  const raw = String(process.env.TOKEN_2022 || 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb').trim();
  try { return new PublicKey(raw); } catch { return null; }
})();

const WSOL = 'So11111111111111111111111111111111111111112';

const NO_JUPITER = String(process.env.NO_JUPITER ?? 'false') === 'true';
const HOLDINGS_DISABLE_QUOTES = String(process.env.HOLDINGS_DISABLE_QUOTES ?? 'true') === 'true'; // default true here

const HOLDINGS_SOURCE = (process.env.HOLDINGS_SOURCE || 'auto').toLowerCase(); // auto|positions|scan
const HOLDINGS_POSITIONS_QUOTES = String(process.env.HOLDINGS_POSITIONS_QUOTES ?? 'false') === 'true';
const POS_QUOTES_MAX = Math.max(5, Number(process.env.HOLDINGS_POSITIONS_QUOTES_MAX ?? 30));

const JUP_SLIPPAGE_BPS = Number.isFinite(Number(process.env.HOLDINGS_JUP_SLIPPAGE_BPS))
  ? Number(process.env.HOLDINGS_JUP_SLIPPAGE_BPS) : 100;

let mapOnlyDexesV6 = (x) => String(x || '').trim();
try {
  const j = await import('./jupClient.mjs');
  if (typeof j.mapOnlyDexes === 'function') mapOnlyDexesV6 = j.mapOnlyDexes;
} catch { /* optional */ }

const ONLY_DEXES_RAW = String(process.env.SELL_ONLY_DEXES ?? process.env.JUP_ONLY_DEXES ?? '').trim();
const ONLY_DEXES = (mapOnlyDexesV6 ? mapOnlyDexesV6(ONLY_DEXES_RAW) : ONLY_DEXES_RAW) || '';

const SELL_ALLOW_2HOP = String(process.env.SELL_ALLOW_2HOP ?? 'true') === 'true';
const RESTRICT_TOKENS_ENV =
  String(process.env.HOLDINGS_RESTRICT_TOKENS ?? process.env.JUP_RESTRICT_TOKENS ?? 'false') === 'true';

const QUOTE_CONCURRENCY = Math.max(1, Number(process.env.HOLDINGS_QUOTE_CONCURRENCY ?? 3));
const SNAPSHOT_TTL_MS   = Math.max(500, Number(process.env.HOLDINGS_CACHE_MS ?? 2500));
const JUP_CACHE_MAX     = Math.max(50, Number(process.env.HOLDINGS_JUP_CACHE_MAX ?? 500));

const TOKEN_META_CACHE_MAX = Math.max(200, Number(process.env.TOKEN_META_CACHE_MAX ?? 1000));
const MINT_DEC_CACHE_MAX   = Math.max(200, Number(process.env.MINT_DEC_CACHE_MAX ?? 1000));

const DATA_DIR      = path.resolve(process.env.DATA_DIR || './data');
const HOLDINGS_PATH = path.resolve(process.env.HOLDINGS_PATH || path.join(DATA_DIR, 'holdings.json'));

const tokenMetadataCache = new Map();
const mintDecimalsCache  = new Map();
const jupQuoteCache      = new Map();

let _lastSnapshot = null;
let _lastSnapshotAt = 0;
let __restrictMustBeTrue = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function lruGet(map, key) { const v = map.get(key); if (v === undefined) return undefined; map.delete(key); map.set(key, v); return v; }
function lruSet(map, key, val, maxSize) { if (map.has(key)) map.delete(key); map.set(key, val); while (map.size > maxSize) { const first = map.keys().next().value; map.delete(first); } }

/* ----------------------------- FS Helpers ------------------------------- */
function ensureDir(p){ try { fs.mkdirSync(path.dirname(p), { recursive: true }); } catch {} }
function readJson(file, fb){
  try {
    if (!fs.existsSync(file)) return fb;
    const raw = fs.readFileSync(file, 'utf8');
    return raw ? JSON.parse(raw) : fb;
  } catch { return fb; }
}
function writeJsonAtomic(file, obj, space){
  try {
    ensureDir(file);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, space ?? 2));
    fs.renameSync(tmp, file);
  } catch(e){ console.error('[holdings] save failed:', e?.message || e); }
}

/* ----------------------------- Utilities -------------------------------- */
async function mapLimit(items, limit, fn) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const res = new Array(items.length);
  let i = 0;
  const runners = Array(Math.min(limit, items.length)).fill(0).map(async () => {
    for (;;) {
      const idx = i++;
      if (idx >= items.length) break;
      res[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return res;
}

async function findMetadataPDA(mint) {
  const [pda] = await PublicKey.findProgramAddress(
    [Buffer.from('metadata'), METADATA_PROGRAM_ID.toBuffer(), new PublicKey(mint).toBuffer()],
    METADATA_PROGRAM_ID
  );
  return pda;
}

async function getTokenSymbol(mint) {
  const cached = lruGet(tokenMetadataCache, mint);
  if (cached) return cached;
  try {
    const pda = await findMetadataPDA(mint);
    const info = await connection.getAccountInfo(pda, 'confirmed');
    if (!info?.data) { lruSet(tokenMetadataCache, mint, mint, TOKEN_META_CACHE_MAX); return mint; }
    let decoded; try { decoded = Metadata.deserialize(info.data); } catch { decoded = null; }
    const metadata = Array.isArray(decoded) ? decoded[0] : decoded;
    let symbol = metadata?.data?.symbol;
    if (typeof symbol === 'string') symbol = symbol.replace(/\0/g, '').trim();
    const final = (symbol && symbol.length ? symbol : mint);
    lruSet(tokenMetadataCache, mint, final, TOKEN_META_CACHE_MAX);
    return final;
  } catch {
    lruSet(tokenMetadataCache, mint, mint, TOKEN_META_CACHE_MAX);
    return mint;
  }
}

async function getMintDecimals(mint) {
  const cached = lruGet(mintDecimalsCache, mint);
  if (cached !== undefined) return cached;
  try {
    const info = await connection.getParsedAccountInfo(new PublicKey(mint), 'confirmed');
    const dec = info?.value?.data?.parsed?.info?.decimals;
    const out = Number.isFinite(dec) ? Number(dec) : null;
    lruSet(mintDecimalsCache, mint, out, MINT_DEC_CACHE_MAX);
    return out;
  } catch {
    lruSet(mintDecimalsCache, mint, null, MINT_DEC_CACHE_MAX);
    return null;
  }
}

function uiToRawString(uiAmount, decimals) {
  if (!Number.isFinite(Number(uiAmount)) || Number(uiAmount) <= 0 || !Number.isInteger(decimals)) return '0';
  const n = Number(uiAmount);
  const s = n.toFixed(Math.min(Math.max(decimals, 0), 18));
  const [i, f = ''] = s.split('.');
  const frac = (f + '0'.repeat(decimals)).slice(0, decimals);
  const rawStr = (i.replace(/^0+/, '') || '0') + frac;
  return rawStr.replace(/^0+/, '') || '0';
}

/* --------------------------- Balance Scanners ---------------------------- */
async function getParsedTokenAccountsByOwnerAll(ownerPk) {
  const out = [];
  try {
    const res = await connection.getParsedTokenAccountsByOwner(ownerPk, { programId: TOKEN_2019 }, 'confirmed');
    if (Array.isArray(res?.value)) out.push(...res.value);
  } catch {}
  if (TOKEN_2022) {
    try {
      const res22 = await connection.getParsedTokenAccountsByOwner(ownerPk, { programId: TOKEN_2022 }, 'confirmed');
      if (Array.isArray(res22?.value)) out.push(...res22.value);
    } catch {}
  }
  return out;
}

async function getLargestTokenAccount(ownerPk, mint) {
  try {
    const res = await connection.getParsedTokenAccountsByOwner(
      ownerPk,
      { mint: new PublicKey(mint) },
      'confirmed'
    );
    if (!res.value?.length) return null;
    let best = res.value[0];
    for (const v of res.value) {
      const a = BigInt(v.account.data.parsed.info.tokenAmount.amount);
      const b = BigInt(best.account.data.parsed.info.tokenAmount.amount);
      if (a > b) best = v;
    }
    return best;
  } catch {
    return null;
  }
}

/* ----------------------------- Scan → Holdings --------------------------- */
async function scanWalletToHoldings() {
  const wallet = getKeypair().publicKey;
  const parsedAccounts = await getParsedTokenAccountsByOwnerAll(wallet);

  const byMint = new Map();
  for (const a of parsedAccounts) {
    const info = a?.account?.data?.parsed?.info;
    const mint = info?.mint;
    const t = info?.tokenAmount;
    const raw = BigInt(t?.amount ?? '0');
    const decimals = Number(t?.decimals ?? 0);
    const ui = Number(t?.uiAmount ?? 0);
    if (!mint || ui <= 0) continue;

    const cur = byMint.get(mint) || { raw: 0n, decimals, ui: 0 };
    byMint.set(mint, { raw: cur.raw + raw, decimals, ui: cur.ui + ui });
  }

  // fallback probe for recent buys (if zero from main scan)
  if (byMint.size === 0) {
    try {
      const trades = await getTrades();
      const recentBuys = (Array.isArray(trades) ? trades : [])
        .filter(t => (t?.type === 'buy' || t?.side === 'buy') && t?.mint)
        .slice(-20)
        .reverse()
        .map(t => t.mint);
      const seen = new Set();
      for (const mint of recentBuys) {
        if (seen.has(mint)) continue;
        seen.add(mint);
        const acc = await getLargestTokenAccount(wallet, mint);
        const tok = acc?.account?.data?.parsed?.info?.tokenAmount;
        const ui = Number(tok?.uiAmount ?? 0);
        if (ui > 0) {
          const decimals = Number(tok?.decimals ?? 0);
          const raw = BigInt(tok?.amount ?? '0');
          byMint.set(mint, { raw, decimals, ui });
        }
      }
    } catch {}
  }

  const mints = [...byMint.keys()];
  if (mints.length === 0) return [];

  const enriched = await mapLimit(
    mints,
    QUOTE_CONCURRENCY,
    async (mint) => {
      const { raw, decimals, ui } = byMint.get(mint);
      const [estSol, symbol] = await Promise.all([
        0, // quotes disabled here; autosell will quote when needed
        getTokenSymbol(mint),
      ]);
      return {
        mint,
        symbol,
        name: symbol,
        amount: Number.isFinite(ui) ? Number((ui.toFixed ? ui.toFixed(6) : ui)) : ui,
        decimals,
        usdValue: 0,
        estSolValue: estSol,
        buyAmount: 0,
        buyTimestamp: null,
        avgPriceSol: 0,
        status: 'holding',
        venue: 'scan',
        lastSig: null,
      };
    }
  );

  enriched.sort((a, b) => (b.estSolValue || 0) - (a.estSolValue || 0));
  return enriched;
}

/* --------------------------- Durable Snapshot I/O ------------------------ */
function readHoldingsMapFromFile() {
  const obj = readJson(HOLDINGS_PATH, {});
  return obj && typeof obj === 'object' ? obj : {};
}
function writeHoldingsMapToFile(mapObj) {
  writeJsonAtomic(HOLDINGS_PATH, mapObj, 2);
}

/* --------------------------- Merge / Reconcile --------------------------- */
function normalizeFileRecord(mint, rec) {
  // Accept prior formats: {balanceRaw,balanceUi} OR {amountSol} OR {amount}
  const out = {
    mint,
    balanceRaw: null,
    balanceUi: null,
    buyPrice: null,
    timestamp: null,
    lastUpdated: null,
    symbol: '',
    feeBuyLamports: null,
    feeBuySol: null,
  };
  try {
    if (rec && typeof rec === 'object') {
      if (rec.balanceRaw != null) out.balanceRaw = String(rec.balanceRaw);
      if (Number.isFinite(rec.balanceUi)) out.balanceUi = Number(rec.balanceUi);
      if (Number.isFinite(rec.amount)) out.balanceUi = Number(rec.amount);
      if (Number.isFinite(rec.amountSol)) out.buyPrice = Number(rec.amountSol);
      if (Number.isFinite(rec.buyPrice)) out.buyPrice = Number(rec.buyPrice);
      if (Number.isFinite(rec.feeBuySol)) out.feeBuySol = Number(rec.feeBuySol);
      if (Number.isFinite(rec.feeBuyLamports)) out.feeBuyLamports = Number(rec.feeBuyLamports);
      if (rec.timestamp) out.timestamp = Number(rec.timestamp);
      if (rec.lastUpdated) out.lastUpdated = String(rec.lastUpdated);
      if (rec.symbol) out.symbol = String(rec.symbol);
    }
  } catch {}
  return out;
}

function attachBuyContextFromTrades(mint, fileRec, buyTrade) {
  const out = { ...fileRec };
  try {
    if (buyTrade && typeof buyTrade === 'object') {
      if (Number.isFinite(buyTrade.buyAmount)) out.buyPrice = Number(buyTrade.buyAmount);
      if (buyTrade.timestamp) out.timestamp = Number(buyTrade.timestamp);
      if (buyTrade.symbol && !out.symbol) out.symbol = String(buyTrade.symbol);
      if (Number.isFinite(buyTrade.feeBuyLamports)) out.feeBuyLamports = Number(buyTrade.feeBuyLamports);
      if (Number.isFinite(buyTrade.feeBuySol)) out.feeBuySol = Number(buyTrade.feeBuySol);
    }
  } catch {}
  return out;
}

function intoArrayView(mergedMap) {
  const arr = [];
  for (const [mint, rec] of Object.entries(mergedMap)) {
    const amount = Number.isFinite(rec.balanceUi) ? rec.balanceUi : null;
    arr.push({
      mint,
      symbol: rec.symbol || mint,
      name: rec.symbol || mint,
      amount: amount != null ? Number(amount.toFixed?.(6) ?? amount) : 0,
      decimals: null,                  // optional; fetched lazily by consumers if needed
      usdValue: 0,                     // keep placeholder; dashboard can compute
      estSolValue: 0,                  // quotes intentionally disabled here
      buyAmount: Number.isFinite(rec.buyPrice) ? rec.buyPrice : 0,
      buyTimestamp: rec.timestamp ?? null,
      avgPriceSol: 0,
      status: 'holding',
      venue: 'merged',
      lastSig: null,
    });
  }
  // sort highest balance first
  arr.sort((a, b) => (b.amount || 0) - (a.amount || 0));
  return arr;
}

/**
 * Merge priority:
 *  1) On-chain scan (authoritative balances)
 *  2) File snapshot fields not provided by scan (buyPrice/fees/symbol/timestamps)
 *  3) Latest buy trade context for missing buyPrice/symbol/fee fields
 */
async function mergeSourcesToMap(onChainList) {
  const fileMap = readHoldingsMapFromFile(); // mint -> record
  const merged = {};

  // Prefill from on-chain scan (authoritative amount)
  for (const it of (onChainList || [])) {
    const mint = it?.mint;
    if (!mint) continue;
    const fileRec = normalizeFileRecord(mint, fileMap[mint]);

    // derive raw if possible (decimals known later; keep string '0' if unknown)
    const balanceUi = Number.isFinite(it.amount) ? Number(it.amount) : (Number.isFinite(fileRec.balanceUi) ? fileRec.balanceUi : 0);
    const dec = Number.isFinite(it.decimals) ? it.decimals : null;
    const balanceRaw = dec != null ? uiToRawString(balanceUi, dec) : (fileRec.balanceRaw || uiToRawString(balanceUi, 9));

    let mergedRec = {
      mint,
      balanceRaw,
      balanceUi,
      buyPrice: fileRec.buyPrice,
      timestamp: fileRec.timestamp ?? Date.now(),
      lastUpdated: new Date().toISOString(),
      symbol: fileRec.symbol || it.symbol || mint,
      feeBuyLamports: fileRec.feeBuyLamports,
      feeBuySol: fileRec.feeBuySol,
    };

    // If missing buy info, try from latest buy trade
    if (!(Number.isFinite(mergedRec.buyPrice) && mergedRec.buyPrice > 0)) {
      const tr = getBuyRecord(mint);
      mergedRec = attachBuyContextFromTrades(mint, mergedRec, tr);
    }

    merged[mint] = mergedRec;
  }

  // Bring over file-only positions that weren’t seen on-chain (do NOT delete—just carry, with zeroed amount if needed)
  for (const [mint, rec] of Object.entries(fileMap)) {
    if (merged[mint]) continue;
    const fileRec = normalizeFileRecord(mint, rec);
    const fallbackUi = Number.isFinite(fileRec.balanceUi) ? fileRec.balanceUi : 0;
    const mergedRec = {
      mint,
      balanceRaw: fileRec.balanceRaw || uiToRawString(fallbackUi, 9),
      balanceUi: fallbackUi,
      buyPrice: fileRec.buyPrice,
      timestamp: fileRec.timestamp ?? Date.now(),
      lastUpdated: new Date().toISOString(),
      symbol: fileRec.symbol || mint,
      feeBuyLamports: fileRec.feeBuyLamports,
      feeBuySol: fileRec.feeBuySol,
    };
    // Try enrich with trades if no buyPrice
    if (!(Number.isFinite(mergedRec.buyPrice) && mergedRec.buyPrice > 0)) {
      const tr = getBuyRecord(mint);
      merged[mint] = attachBuyContextFromTrades(mint, mergedRec, tr);
    } else {
      merged[mint] = mergedRec;
    }
  }

  return merged;
}

/* --------------------------------- Main ---------------------------------- */
/**
 * Returns an ARRAY view (stable API) of merged holdings (on-chain + file + trades).
 * Uses a short-lived in-memory cache to avoid excessive RPC hits.
 */
export async function getHoldings() {
  if (_lastSnapshot && (Date.now() - _lastSnapshotAt) <= SNAPSHOT_TTL_MS) {
    return _lastSnapshot;
  }

  let onChain = [];
  try {
    onChain = await scanWalletToHoldings();
  } catch { onChain = []; }

  const mergedMap = await mergeSourcesToMap(onChain);

  // Persist merged snapshot back to file (durable for dashboards / other modules)
  try { writeHoldingsMapToFile(mergedMap); } catch {}

  const arrayView = intoArrayView(mergedMap);

  _lastSnapshot = arrayView;
  _lastSnapshotAt = Date.now();
  return arrayView;
}

/**
 * Force refresh (ignores cache), rescans chain, merges, persists, and returns array view.
 */
export async function refreshHoldings() {
  _lastSnapshot = null; _lastSnapshotAt = 0;
  return getHoldings();
}

/**
 * Return merged MAP view (mint → record) without converting to the array format.
 */
export async function getHoldingsMap() {
  // ensure at least one merge cycle happened recently
  if (!_lastSnapshot || (Date.now() - _lastSnapshotAt) > SNAPSHOT_TTL_MS) {
    await getHoldings();
  }
  // return what is on disk (durable and most compatible for other readers)
  return readHoldingsMapFromFile();
}

/**
 * Get a single mint’s merged position quickly (reads from the durable file and enriches
 * with a just-in-time on-chain check if needed).
 */
export async function getSingleMintPosition(mint) {
  try {
    const map = readHoldingsMapFromFile();
    let rec = normalizeFileRecord(mint, map[mint]);
    if (!rec || !rec.mint) rec = { mint, balanceRaw: '0', balanceUi: 0, buyPrice: null, timestamp: null, lastUpdated: null, symbol: mint, feeBuyLamports: null, feeBuySol: null };

    // If file says unknown or stale, do a quick on-chain probe
    if (!Number.isFinite(rec.balanceUi) || rec.balanceUi <= 0) {
      const owner = getKeypair().publicKey;
      const acc = await getLargestTokenAccount(owner, mint);
      const tok = acc?.account?.data?.parsed?.info?.tokenAmount;
      const ui = Number(tok?.uiAmount ?? 0);
      if (ui > 0) {
        const decimals = Number(tok?.decimals ?? 0);
        rec.balanceUi = ui;
        rec.balanceRaw = uiToRawString(ui, Number.isFinite(decimals) ? decimals : 9);
        rec.lastUpdated = new Date().toISOString();
      }
    }

    // If buy info missing, enrich from latest buy trade
    if (!(Number.isFinite(rec.buyPrice) && rec.buyPrice > 0)) {
      const tr = getBuyRecord(mint);
      rec = attachBuyContextFromTrades(mint, rec, tr);
    }

    return rec;
  } catch {
    return null;
  }
}

/* ======================================================================== */
/* Extra helper for autosell                                                */
/* ======================================================================== */

/**
 * Return total raw lamports for a given mint held by the main wallet.
 */
export async function getTokenBalanceLamports(mint) {
  try {
    const wallet = getKeypair().publicKey;
    const mintPk = new PublicKey(mint);

    const res = await connection.getParsedTokenAccountsByOwner(
      wallet,
      { mint: mintPk },
      'confirmed'
    );

    let total = 0n;
    for (const v of res.value) {
      const info = v.account.data.parsed.info;
      const amount = info?.tokenAmount?.amount ?? '0';
      total += BigInt(amount);
    }

    return total;
  } catch (e) {
    console.error('[holdings] getTokenBalanceLamports failed for', mint, e.message);
    return 0n;
  }
}

/* ======================================================================== */
/* Wallet balance reader (used by aiGovernor, dashboard, etc.)              */
/* ======================================================================== */

/**
 * Return SOL balance for the main wallet (in SOL + lamports).
 * Never throws; always returns { sol, lamports } object.
 */
export async function getWalletBalance(commitment = 'confirmed') {
  try {
    let conn;
    try {
      const rr = await import('./rpcRouter.mjs');
      if (typeof rr.getPrimaryConnection === 'function')
        conn = rr.getPrimaryConnection(commitment);
      else if (typeof rr.getConnection === 'function')
        conn = rr.getConnection({ commitment });
    } catch { conn = null; }

    if (!conn) {
      const { Connection, clusterApiUrl } = await import('@solana/web3.js');
      const rpcUrl =
        process.env.RPC_HELIUS_URL ||
        process.env.HELIUS_URL ||
        process.env.QUICKNODE_RPC_URL ||
        process.env.QUICKNODE_URL ||
        clusterApiUrl('mainnet-beta');
      conn = new Connection(rpcUrl, commitment);
    }

    let publicKey;
    try {
      const { getKeypair } = await import('./wallet.mjs');
      const kp = getKeypair?.();
      if (kp?.publicKey) publicKey = kp.publicKey;
    } catch {}
    if (!publicKey) {
      const { PublicKey } = await import('@solana/web3.js');
      const addr = process.env.WALLET_ADDRESS || process.env.WALLET_PUBLIC_KEY || '';
      if (!addr) return { sol: 0, lamports: 0, note: 'no_wallet' };
      publicKey = new PublicKey(addr);
    }

    const lam = await conn.getBalance(publicKey, commitment).catch(() => 0);
    const sol = Number((lam / 1e9).toFixed(9));
    return { sol, lamports: lam };
  } catch (err) {
    console.warn('[holdings] getWalletBalance error:', err?.message || err);
    return { sol: 0, lamports: 0, note: 'error' };
  }
}

/* ======================================================================== */
/* Final export bundle                                                      */
/* ======================================================================== */
export default {
  getHoldings,
  getTokenBalanceLamports,
  getHoldingsMap,
  refreshHoldings,
  getSingleMintPosition,
  getWalletBalance,
};
