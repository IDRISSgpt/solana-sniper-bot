// File: bot/utils/wallet.mjs
import './env.mjs'; // load root .env consistently
import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import os from 'os';
import path from 'path';
import { Keypair, VersionedTransaction } from '@solana/web3.js';
import { log } from './logger.mjs';

// Router utilities (hedged reads, rotating connections)
import { withRpcHedge, getConnection, rpcStatus } from './rpcRouter.mjs';

// Jito-first unified sender (+ RPC fallback)
import { sendWithJitoFallback } from './sendTx.mjs';

// ✅ Unified AI logic (replaces aiGate)
import { evaluateMint } from '../ai/bandit.mjs';

/* -------------------------------------------------------------------------- */
/* 🛡️  JITO + Engine Guard (new, safe defaults)                                */
/* -------------------------------------------------------------------------- */
const JITO_ENABLED = ['1', 'true', 'yes', 'on'].includes(
  String(process.env.JITO_ENABLED || '').toLowerCase()
);
const ENGINE_ENABLED = ['1', 'true', 'yes', 'on'].includes(
  String(process.env.JITO_ENGINE_ENABLED || '').toLowerCase()
);

let cached = null;

/* ----------------------------- helpers ---------------------------------- */
function stripBom(s = '') {
  return String(s).replace(/^\uFEFF/, '').trim();
}

function toUint8Array(val) {
  if (val instanceof Uint8Array) return val;
  if (Array.isArray(val)) return Uint8Array.from(val.map(Number));

  if (typeof val === 'string') {
    const s = stripBom(val);

    // JSON array or object with {secretKey|privateKey|sk}
    if (s.startsWith('{') || (s.startsWith('[') && s.endsWith(']'))) {
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed)) {
          const u8 = Uint8Array.from(parsed.map(Number));
          if (u8.length >= 64) return u8;
        } else if (parsed && typeof parsed === 'object') {
          const inner =
            parsed.secretKey ??
            parsed.privateKey ??
            parsed.sk ??
            (parsed.type === 'Buffer' && Array.isArray(parsed.data)
              ? parsed.data
              : null);
          const u8 = toUint8Array(inner);
          if (u8 && u8.length >= 64) return u8;
        }
      } catch {
        /* fall through */
      }
    }

    // Comma-separated ints
    if (s.includes(',')) {
      const parts = s.split(',').map((x) => Number(x.trim()));
      if (parts.every(Number.isFinite)) {
        const u8 = Uint8Array.from(parts);
        if (u8.length >= 64) return u8;
      }
    }

    // Hex (allow whitespace and optional 0x)
    const hexClean = s.replace(/^0x/i, '').replace(/\s+/g, '');
    if (/^[0-9a-fA-F]+$/.test(hexClean) && hexClean.length % 2 === 0) {
      const buf = Buffer.from(hexClean, 'hex');
      if (buf.length >= 64) return new Uint8Array(buf);
    }

    // Base64
    try {
      const buf = Buffer.from(s, 'base64');
      if (buf.length >= 64) return new Uint8Array(buf);
    } catch {
      /* ignore */
    }
  }
  return null;
}

function loadKeypairFromFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Keypair file not found at ${filePath}`);
  }

  try {
    const st = fs.statSync(filePath);
    if ((st.mode & 0o077) !== 0) {
      log(`⚠️ ${filePath} is world/group-readable; consider chmod 600`, 'WALLET');
    }
  } catch {
    /* ignore */
  }

  const txtRaw = fs.readFileSync(filePath, 'utf8');
  const txt = stripBom(txtRaw);

  try {
    const parsed = JSON.parse(txt);

    if (!Array.isArray(parsed) && parsed && typeof parsed === 'object') {
      const inner =
        parsed.secretKey ??
        parsed.privateKey ??
        parsed.sk ??
        (parsed.type === 'Buffer' && Array.isArray(parsed.data)
          ? parsed.data
          : null);
      const u8 = toUint8Array(inner);
      if (u8 && u8.length >= 64) return Keypair.fromSecretKey(u8);
      throw new Error(
        'Unsupported object format (need secretKey/privateKey/sk or Buffer.data as bytes/array/hex/base64)'
      );
    }

    if (Array.isArray(parsed)) {
      const u8 = Uint8Array.from(parsed.map(Number));
      if (u8.length >= 64) return Keypair.fromSecretKey(u8);
      throw new Error('Array too short (expected >= 64 numbers)');
    }
  } catch {
    const u8 = toUint8Array(txt);
    if (u8 && u8.length >= 64) return Keypair.fromSecretKey(u8);
    throw new Error(
      'Unsupported non-JSON format (expect JSON array/object, hex, base64, or comma-separated ints)'
    );
  }
}

function expandTilde(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function resolveWalletPath() {
  const envCandidates = [
    process.env.WALLET_PATH,
    process.env.KEYPAIR_PATH,
    process.env.SOLANA_KEYPAIR,
    process.env.SOLANA_WALLET,
    process.env.KEYPAIR_FILE,
  ]
    .map((s) => (s || '').trim())
    .filter(Boolean);

  const candidates = [
    ...envCandidates,
    path.join(os.homedir(), '.config', 'solana', 'id.json'),
  ];

  for (const p of candidates) {
    const expanded = expandTilde(p);
    const abs = path.resolve(expanded);
    if (fs.existsSync(abs)) return abs;
  }
  const fallback = expandTilde(
    envCandidates[0] ||
      path.join(os.homedir(), '.config', 'solana', 'id.json')
  );
  return path.resolve(fallback);
}

function loadFromEnvSecretIfAllowed() {
  const allow = String(process.env.WALLET_ALLOW_ENV_SECRET ?? 'false') === 'true';
  if (!allow) return null;

  const candidates = [
    process.env.WALLET_SECRET_KEY_JSON,
    process.env.WALLET_SECRET_KEY,
    process.env.PRIVATE_KEY,
    process.env.SOLANA_PRIVATE_KEY,
  ].filter(Boolean);

  for (const raw of candidates) {
    try {
      const s = stripBom(raw);
      if (s.startsWith('{') || s.startsWith('[')) {
        const obj = JSON.parse(s);
        const field =
          obj.secretKey ??
          obj.privateKey ??
          obj.sk ??
          (obj.type === 'Buffer' && Array.isArray(obj.data)
            ? obj.data
            : null);
        const u8 = toUint8Array(field);
        if (u8 && u8.length >= 64) return Keypair.fromSecretKey(u8);
      }
    } catch {
      /* ignore */
    }
    const u8 = toUint8Array(raw);
    if (u8 && u8.length >= 64) return Keypair.fromSecretKey(u8);
  }
  return null;
}

function assertExpectedAddress(kp, sourceLabel) {
  const expected = (
    process.env.WALLET_ADDRESS || process.env.WALLET_PUBLIC_KEY || ''
  ).trim();
  const strict = String(process.env.WALLET_STRICT_ADDRESS ?? 'true') === 'true';
  if (!expected) return;

  const actual = kp.publicKey.toBase58();
  if (actual === expected) return;

  const msg =
    `[wallet] Loaded pubkey ${actual} from ${sourceLabel} ` +
    `but expected ${expected} (WALLET_ADDRESS/WALLET_PUBLIC_KEY).`;
  if (strict) {
    throw new Error(`${msg} Aborting (WALLET_STRICT_ADDRESS=true).`);
  } else {
    log(`⚠️ ${msg}`, 'WALLET');
  }
}

/* --------------------------------- API ---------------------------------- */
export function getKeypair() {
  if (cached) return cached;

  // 1) optional env secret (disabled by default)
  const envKP = loadFromEnvSecretIfAllowed();
  if (envKP) {
    cached = envKP;
    const pub = cached.publicKey.toBase58();
    log(`[wallet] using secret from ENV (WALLET_ALLOW_ENV_SECRET=true) | owner=${pub}`, 'WALLET');
    try {
      console.info(`[wallet] using secret from ENV | owner=${pub}`);
    } catch {}
    assertExpectedAddress(cached, 'ENV secret');
    try {
      globalThis.WALLET_PUBLIC_KEY = pub;
    } catch {}
    return cached;
  }

  // 2) file path
  const filePath = resolveWalletPath();
  try {
    cached = loadKeypairFromFile(filePath);
  } catch (e) {
    throw new Error(`[wallet] Failed to load keypair from "${filePath}": ${e.message}`);
  }

  const pub = cached.publicKey.toBase58();
  log(`[wallet] using ${filePath} | owner=${pub}`, 'WALLET');
  try {
    console.info(`[wallet] using file ${filePath} | owner=${pub}`);
  } catch {}
  assertExpectedAddress(cached, `file:${filePath}`);
  try {
    globalThis.WALLET_PUBLIC_KEY = pub;
  } catch {}

  return cached;
}

export const getPublicKey = () => getKeypair().publicKey;
export const getPublicKeyString = () => getKeypair().publicKey.toBase58();
export function clearWalletCache() {
  cached = null;
}

/* ------------------- Router-powered helpers ---------------------- */
export async function walletRead(fn, commitment = 'processed') {
  return withRpcHedge((conn) => fn(conn), { commitment });
}
export function getSendConnection(commitment = 'processed') {
  return getConnection({ commitment });
}

/* ------------------------- Cached Balance: background updater ------------------------- */
/*
  Added caching layer to avoid blocking hot buy/sell paths on RPC latency.
  - Starts a background async updater when module loads (if enabled via env).
  - getCachedWalletBalance() returns immediate cached numeric balance or null if not populated.
  - getWalletBalance() still performs an on-demand RPC call but also updates the cache.
  - Poll interval is configurable with WALLET_BALANCE_POLL_MS (default 15s).
*/

const BALANCE_POLL_MS = Number(process.env.WALLET_BALANCE_POLL_MS ?? 15000);
const BALANCE_POLL_ENABLED = String(process.env.WALLET_BALANCE_POLL_ENABLED ?? 'true').toLowerCase() === 'true';

globalThis._cached_wallet_balance = typeof globalThis._cached_wallet_balance !== 'undefined' ? globalThis._cached_wallet_balance : null;
globalThis._cached_wallet_balance_updated_at = typeof globalThis._cached_wallet_balance_updated_at !== 'undefined' ? globalThis._cached_wallet_balance_updated_at : 0;
let _balancePollStarted = typeof globalThis._balancePollStarted !== 'undefined' ? globalThis._balancePollStarted : false;

export function getCachedWalletBalance() {
  // returns lamports (number) or null if not populated
  return globalThis._cached_wallet_balance ?? null;
}

async function _refreshCachedBalance() {
  try {
    const bal = await getWalletBalance({ _internal_no_cache: true }).catch((e) => {
      // keep old cache on error
      log(`[wallet] cached balance refresh error: ${e?.message || e}`, 'WALLET');
      return null;
    });
    if (typeof bal === 'number') {
      globalThis._cached_wallet_balance = bal;
      globalThis._cached_wallet_balance_updated_at = Date.now();
      // occasional info log (quiet by default)
      // log(`[wallet] cached balance updated: ${bal / 1e9} SOL`, 'WALLET');
    }
  } catch (e) {
    log(`[wallet] _refreshCachedBalance unexpected error: ${e?.message || e}`, 'WALLET');
  }
}

function _startBalancePollIfNeeded() {
  if (!BALANCE_POLL_ENABLED) return;
  if (_balancePollStarted) return;
  _balancePollStarted = true;
  try {
    // run an immediate refresh (don't await)
    _refreshCachedBalance();
    setInterval(() => {
      _refreshCachedBalance();
    }, Math.max(1000, BALANCE_POLL_MS));
    globalThis._balancePollStarted = true;
    log(`[wallet] balance poll started | interval=${BALANCE_POLL_MS}ms`, 'WALLET');
  } catch (e) {
    log(`[wallet] failed to start balance poll: ${e?.message || e}`, 'WALLET');
  }
}

// start poll eagerly (non-blocking)
_startBalancePollIfNeeded();

/* ------------------------- Raw TX plumbing ------------------------- */
function isVtx(x) {
  return (
    x instanceof VersionedTransaction ||
    (x && typeof x.serialize === 'function' && typeof x.sign === 'function')
  );
}
function isBase64(s) {
  return typeof s === 'string' && /^[A-Za-z0-9+/=\s]+$/.test(s) && s.length > 0;
}
function normalizeForSendTx(rawTransaction) {
  const arr = Array.isArray(rawTransaction) ? rawTransaction : [rawTransaction];
  const out = [];

  for (const x of arr) {
    if (!x) continue;
    if (isVtx(x)) {
      out.push(x);
      continue;
    }
    if (x instanceof Uint8Array) {
      out.push(Buffer.from(x).toString('base64'));
      continue;
    }
    if (Buffer.isBuffer(x)) {
      out.push(Buffer.from(x).toString('base64'));
      continue;
    }
    if (isBase64(x)) {
      out.push(String(x).trim());
      continue;
    }

    try {
      const coerced = Uint8Array.from(x);
      out.push(Buffer.from(coerced).toString('base64'));
    } catch {}
  }
  return out;
}

/* --------------------------- Engine Loader ------------------------- */
let _engineMod = undefined;
async function maybeLoadEngine() {
  if (_engineMod !== undefined) return _engineMod;
  try {
    _engineMod = await import('./engineSubmitter.mjs');
  } catch {
    _engineMod = false;
  }
  return _engineMod;
}
function pickMintId(opts = {}) {
  return opts.mintId || opts.mint || opts.tokenMint || opts.mintAddress || null;
}

/* ------------------------- Engine send try -------------------------- */
async function tryEngineFirst(rawTransaction, opts = {}) {
  if (!ENGINE_ENABLED) return { ok: false, reason: 'ENGINE_DISABLED' };
  const allowEngine = opts.allowEngine !== false;
  if (!allowEngine) return { ok: false, reason: 'ENGINE_DISABLED' };

  const engine = await maybeLoadEngine();
  if (!engine || engine === false || typeof engine.attemptBuyViaEngine !== 'function') {
    return { ok: false, reason: 'ENGINE_MODULE_MISSING' };
  }

  const list = normalizeForSendTx(rawTransaction).map((item) =>
    typeof item === 'string'
      ? Uint8Array.from(Buffer.from(item, 'base64'))
      : item instanceof VersionedTransaction
      ? item.serialize()
      : item
  );

  const connection = getSendConnection(opts.commitment || 'processed');

  try {
    const res = await engine.attemptBuyViaEngine(connection, list, opts);
    if (res && res.signature) {
      log(`[wallet→engine] ✅ sent via Engine sig=${res.signature}`, 'WALLET');
      return { ok: true, signature: res.signature, engine: true, result: res };
    }
    return { ok: false, reason: res?.reason || 'ENGINE_SEND_FAILED', error: res?.error };
  } catch (e) {
    log(`[wallet→engine] ❌ exception ${e?.message || e}`, 'WALLET');
    return { ok: false, reason: e?.code || 'ENGINE_EXCEPTION', error: e };
  }
}

/* ---------------------- Primary unified sender ---------------------- */
export async function sendRawTransaction(rawTransaction, opts = {}) {
  const engineTry = await tryEngineFirst(rawTransaction, opts);
  if (engineTry.ok && engineTry.signature) return engineTry.signature;
  if (engineTry.reason === 'AI_DENY' && opts.aiGateRequired) {
    const err = new Error('AI_GATE_DENY');
    err.code = 'AI_GATE_DENY';
    throw err;
  }

  const items = normalizeForSendTx(rawTransaction);
  let lastErr = null;

  for (const item of items) {
    try {
      const sig = await sendWithJitoFallback(null, item, {
        commitment: String(opts.commitment || process.env.RPC_COMMITMENT || 'confirmed'),
        skipPreflight: Boolean(opts.skipPreflight),
        maxRetries: Number.isFinite(Number(opts.maxRetries)) ? Number(opts.maxRetries) : 3,
        broadcastFanout: Math.max(
          1,
          Number(process.env.RPC_BROADCAST_FANOUT ?? process.env.BROADCAST_FANOUT ?? 2)
        ),
        ...(typeof opts.preferJito === 'boolean' ? { preferJito: opts.preferJito } : {}),
        ...(typeof opts.confirmAfter === 'boolean' ? { confirmAfter: opts.confirmAfter } : {}),
      });
      log(`[wallet→sendTx] ✅ sent sig=${sig}`, 'WALLET');
      return sig;
    } catch (e) {
      lastErr = e;
      log(`[wallet→sendTx] ❌ send failed: ${e?.message || e}`, 'WALLET');
    }
  }

  if (lastErr) throw lastErr;
  throw new Error('SEND_FAILED_NO_ATTEMPTS');
}

export async function sendRawTransactionViaEngine(rawTransaction, opts = {}) {
  const engineTry = await tryEngineFirst(rawTransaction, { ...opts, allowEngine: true });
  if (engineTry.ok && engineTry.signature) return engineTry.signature;

  if (opts.allowFallback === false) {
    const err = new Error(`ENGINE_ONLY_FAILED: ${engineTry.reason || 'UNKNOWN'}`);
    err.code = 'ENGINE_ONLY_FAILED';
    throw err;
  }
  return sendRawTransaction(rawTransaction, { ...opts, allowEngine: false });
}

/* ------------------------- Wallet balance helpers ------------------------- */
/*
  getWalletBalance(opts)
   - opts._internal_no_cache : if true, always perform RPC call and don't use cache
   - returns lamports (number)
*/
export async function getWalletBalance(opts = {}) {
  // If caller explicitly bypasses cache, perform on-demand RPC and update cache
  const bypassCache = Boolean(opts && opts._internal_no_cache);

  if (!bypassCache && globalThis._cached_wallet_balance != null) {
    // quick-return cached value (immediate)
    return globalThis._cached_wallet_balance;
  }

  // Otherwise perform RPC call (this may take ~50-400ms depending on RPC)
  const pub = getPublicKey();
  try {
    const out = await withRpcHedge(
      (c) => c.getBalance(pub, String(opts.commitment || process.env.RPC_COMMITMENT || 'processed')),
      { commitment: opts.commitment || process.env.RPC_COMMITMENT || 'processed' }
    );
    const val = typeof out === 'number' ? out : out?.value ?? 0;
    // update cache
    globalThis._cached_wallet_balance = val;
    globalThis._cached_wallet_balance_updated_at = Date.now();
    return val;
  } catch (e) {
    log(`[wallet] getWalletBalance RPC error: ${e?.message || e}`, 'WALLET');
    // fallback to cached value if available
    if (globalThis._cached_wallet_balance != null) return globalThis._cached_wallet_balance;
    throw e;
  }
}

export function getCachedBalanceAgeMs() {
  if (!globalThis._cached_wallet_balance_updated_at) return null;
  return Date.now() - globalThis._cached_wallet_balance_updated_at;
}

export function getCachedWalletBalanceSecondsOld() {
  const age = getCachedBalanceAgeMs();
  return typeof age === 'number' ? Math.floor(age / 1000) : null;
}

/* ------------------------- Engine send try (helper) -------------------------- */
/* (already defined above) */

/* ---------------------- Remaining exports ---------------------- */
export function getRpcStats() {
  return rpcStatus();
}

export default getKeypair;

// ─────────────────────────────────────────────────────────────────────────────
// 🧩 Helper: getLargestTokenAccount (RPC-safe version for autosell)
// ─────────────────────────────────────────────────────────────────────────────
import { Connection, PublicKey } from "@solana/web3.js";

/**
 * Returns the wallet's largest token account for a given mint.
 * Uses rpcRouter active lane (Helius / QuickNode).
 * Safe against malformed mints, junk suffixes, or accidental wallet-as-mint calls.
 */
export async function getLargestTokenAccount(mint) {
  try {
    // coerce to string and clean up obvious junk
    mint = String(mint ?? "").trim();

    // skip empty or malformed
    if (!mint || mint.length < 32 || mint.length > 60) {
      log(`[wallet] ⚠️ skipped invalid mint len=${mint.length} val=${mint}`, "WALLET");
      return null;
    }

    // skip if it's our wallet address (common autosell bug)
    const walletAddr = String(process.env.WALLET_ADDRESS || "").trim();
    if (walletAddr && mint === walletAddr) {
      log(`[wallet] ⚠️ skipped self-wallet mint=${mint}`, "WALLET");
      return null;
    }

    // strip suffixes & non-base58 chars
    mint = mint
      .replace(/(pump|meteora|raydium|portal|jup|dex|swap).*$/i, "")
      .replace(/[^1-9A-HJ-NP-Za-km-z]/g, "");

    if (mint.length < 32 || mint.length > 44) {
      log(`[wallet] ⚠️ skipped invalid mint=${mint}`, "WALLET");
      return null;
    }

    // verify Base58 → PublicKey
    let mintKey;
    try {
      mintKey = new PublicKey(mint);
    } catch {
      log(`[wallet] ⚠️ invalid Base58 mint skipped=${mint}`, "WALLET");
      return null;
    }

    const conn = getConnection({ commitment: "confirmed" });
    const endpoint =
      conn.rpcEndpoint || conn._rpcEndpoint || "https://api.mainnet-beta.solana.com";
    const connection = new Connection(endpoint, { commitment: "confirmed" });

    const ownerKey = new PublicKey(walletAddr);
    const tokenAccounts = await connection
      .getTokenAccountsByOwner(ownerKey, { mint: mintKey })
      .catch((e) => {
        log(`[wallet] ⚠️ RPC failed for mint=${mint} → ${e.message}`, "WALLET");
        return null;
      });

    if (!tokenAccounts?.value?.length) return null;

    let largest = null;
    let maxAmount = 0n;

    for (const acc of tokenAccounts.value) {
      const info = await connection.getTokenAccountBalance(acc.pubkey).catch(() => null);
      const amt = BigInt(info?.value?.amount || 0n);
      if (amt > maxAmount) {
        maxAmount = amt;
        largest = { pubkey: acc.pubkey.toBase58(), amount: amt.toString() };
      }
    }

    return largest;
  } catch (err) {
    log(`[wallet] getLargestTokenAccount error: ${err?.message}`, "WALLET");
    return null;
  }
}
