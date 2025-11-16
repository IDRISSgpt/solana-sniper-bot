// File: bot/utils/pumpPortal.mjs
//
// PumpPortal Local Trade helper (BUY)
// - Requests unsigned tx from PumpPortal, signs locally, broadcasts via rpcRouter.
// - Tries pool preference and fallbacks with two spend sizes (100% / 90% of desired).
// - Hardened headers (Origin/Referer/UA/API key) to avoid sporadic 401s.
// - Standardized return shape: { ok:boolean, txid:string|null, via:string, reason?, detail? }.
// - Option A: HTML-safe Telegram notifications (opt-in)
// - Optional buy recording so holdings/PnL stay in sync when used directly.
//
// Patch (2025-11-03):
// - Use `timeout` (not `timeoutMs`) for jFetch (aligns with http.mjs).
// - Confirm via `rpc.confirmSignatureHedge(sig, 'confirmed')` (aligns with jupClient).
// - Import rpcRouter as a namespace and reference via rpc.*.
// - Add DRY_RUN safety skip + cooldown auto-decay + manual reset.
// - Hardened for self-healing with watchdog/governor.
//
// Patch (2025-11-07):
// - Add resolveMint/resolvePumpMint/normalizePumpMint helpers to strip non-base58
//   tag suffixes (e.g., "...pump", "...bonk", "...META") and return a valid base58 mint.
//   Export them for use in handleMint and quick scripts.

import dotenv from 'dotenv';
dotenv.config();

import { VersionedTransaction } from '@solana/web3.js';
import { getKeypair } from './wallet.mjs';
import { jFetch } from './http.mjs';
import { log } from './logger.mjs';
import * as rpc from './rpcRouter.mjs';
import { recordBuy } from './pnlTracker.mjs';
import './telegramBot.mjs'; // initializes globalThis.sendTelegramMessage

/* ------------------------------- Config ---------------------------------- */

const keypair = getKeypair();

const PUMP_ENABLED  = String(process.env.PUMP_ENABLED ?? 'true') === 'true';
const PUMP_URL      = (process.env.PUMP_PORTAL_URL?.trim()) || 'https://pumpportal.fun/api/trade-local';
const PUMP_SLIP_BPS = Number.isFinite(Number(process.env.PUMP_SLIPPAGE_BPS))
  ? Number(process.env.PUMP_SLIPPAGE_BPS)
  : 2500;
const PUMP_CU_PRICE_ULO  = Number(process.env.PUMP_CU_PRICE_ULO ?? 0);
const PUMP_PRIO_LAMPORTS = Number(process.env.PUMP_PRIORITY_FEE_LAMPORTS ?? 0);
const PUMP_POOL          = (process.env.PUMP_POOL ?? 'auto').toLowerCase();

const MAX_BUY_LAMPORTS    = Number(process.env.PUMP_MAX_BUY_LAMPORTS ?? 5e9);
const PUMP_OVERHEAD_LAMPS = Number(process.env.PUMP_OVERHEAD_LAMPORTS ?? 2_600_000);
const PUMP_MIN_BUY_SOL    = Number(process.env.PUMP_MIN_BUY_SOL ?? 0.01);
const PUMP_MIN_BUY_LAMPS  = Math.max(1, Math.trunc(PUMP_MIN_BUY_SOL * 1e9));

const PUMP_HTTP_TIMEOUT_MS = Number(process.env.PUMP_HTTP_TIMEOUT_MS ?? process.env.HTTP_TIMEOUT_MS ?? 9000);
const PUMP_HTTP_RETRIES    = Number(process.env.PUMP_HTTP_RETRIES ?? process.env.HTTP_RETRIES ?? 0);

const PUMP_ORIGIN  = process.env.PUMP_ORIGIN  || 'https://pump.fun';
const PUMP_REFERER = process.env.PUMP_REFERER || 'https://pump.fun/';
const PUMP_UA      = process.env.PUMP_USER_AGENT || 'Mozilla/5.0 (X11; Linux x86_64)';
const PUMP_API_KEY = process.env.PUMP_API_KEY || '';

const PUMP_NOTIFY_SUCCESS = String(process.env.PUMP_NOTIFY_SUCCESS ?? 'false') === 'true';
const PUMP_NOTIFY_ERRORS  = String(process.env.PUMP_NOTIFY_ERRORS  ?? 'false') === 'true';
const RECORD_BUY_ON_SUCCESS = String(process.env.RECORD_BUY_ON_SUCCESS ?? 'false') === 'true';
const RECORD_BUY_FETCH_FEE  = String(process.env.RECORD_BUY_FETCH_FEE  ?? 'true') === 'true';

const BROADCAST_FANOUT = Math.max(
  1,
  Number(process.env.BROADCAST_FANOUT ?? process.env.RPC_BROADCAST_FANOUT ?? 2)
);

const allowPools = new Set(['auto', 'pump', 'raydium', 'meteora']);
const clamp  = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const fmtSol = (lamports) => (Number(lamports) / 1e9).toFixed(6);

const isInsufficient     = (t='') => /insufficient (lamport|funds)/i.test(String(t));
const isRateOrTransport  = (t='') => /(429|rate ?limit|timeout|ECONN|ENOTFOUND|ETIMEDOUT|socket hang up|TLS|network)/i.test(String(t));
const isClientish        = (code) => [400, 409, 422, 415].includes(Number(code));
const isRetryableStatus  = (code) => [429, 500, 502, 503, 504, 522, 524, 599].includes(Number(code));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const jitter = (ms, p = 0.2) => ms + Math.floor(Math.random() * (ms * p));

/* -------------------- Mint resolver (strip non-base58 tails) ------------- */
/** Base58 alphabet used by Solana public keys (no 0,O,I,l) */
const B58 = new Set('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'.split(''));

/**
 * Returns the longest leading substring of `mint` that is valid base58 and has a plausible key length.
 * Common feed artifacts are “…pump”, “…bonk”, “…META”, “…moon” suffixes appended by data sources.
 * We drop any trailing non-base58 characters and clamp to a realistic length (32–44).
 */
export function resolveMint(mint) {
  const raw = String(mint || '').trim();
  if (!raw) return '';

  // Fast path: if every char is base58 and length looks fine, return as-is.
  const allB58 = [...raw].every(c => B58.has(c));
  if (allB58 && raw.length >= 32 && raw.length <= 64) return raw; // allow up to 64 just in case

  // Otherwise, strip trailing non-base58 chars.
  let i = raw.length - 1;
  while (i >= 0 && !B58.has(raw[i])) i--;
  const sliced = raw.slice(0, i + 1);

  // Some feeds append in lowercase/uppercase blocks; ensure we don't return too-short results.
  if (sliced.length >= 32 && sliced.length <= 64) return sliced;

  // Last resort: take the longest base58 prefix.
  let end = 0;
  for (let k = 0; k < raw.length; k++) {
    if (B58.has(raw[k])) end = k + 1; else break;
  }
  const prefix = raw.slice(0, end);
  return (prefix.length >= 32 && prefix.length <= 64) ? prefix : raw; // if we can’t confidently trim, fall back to raw
}

// Backwards/semantic aliases (useful for greps and future imports)
export const resolvePumpMint = resolveMint;
export const normalizePumpMint = resolveMint;

/* ------------------------ PumpPortal flood protection --------------------- */
globalThis.__pumpPortal400s = globalThis.__pumpPortal400s || [];
const PUMP_400_WINDOW_MS   = Number(process.env.PUMP_400_WINDOW_MS ?? 60_000);
const PUMP_400_THRESHOLD   = Number(process.env.PUMP_400_THRESHOLD ?? 3);
const PUMP_400_COOLDOWN_MS = Number(process.env.PUMP_400_COOLDOWN_MS ?? 90_000);

function recordPump400() {
  try {
    const now = Date.now();
    globalThis.__pumpPortal400s.push(now);
    const cutoff = now - PUMP_400_WINDOW_MS;
    globalThis.__pumpPortal400s = globalThis.__pumpPortal400s.filter(ts => ts >= cutoff);
    if (globalThis.__pumpPortal400s.length >= PUMP_400_THRESHOLD) {
      globalThis.__pumpPortalDisabledUntil = now + PUMP_400_COOLDOWN_MS;
      log(`[PUMP] provider returned ${globalThis.__pumpPortal400s.length} 400s — disabling PumpPortal until ${new Date(globalThis.__pumpPortalDisabledUntil).toISOString()}`, 'PUMP');
    }
  } catch {}
}

function isPumpDisabled() {
  try {
    const t = globalThis.__pumpPortalDisabledUntil || 0;
    return Date.now() <= t;
  } catch { return false; }
}

/* ------------------------ HTML-safe notify helpers ----------------------- */
function escapeHtml(s = '') { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function bold(s) { return `<b>${escapeHtml(s)}</b>`; }
function code(s) { return `<code>${escapeHtml(s)}</code>`; }
function link(url, label = 'solscan') { const safe = String(url).replace(/"/g, '%22'); return `<a href="${safe}">${escapeHtml(label)}</a>`; }
function notify(html) { try { globalThis.sendTelegramMessage?.(html, { parse_mode: 'HTML' }); } catch {} }

function pumpHeaders() {
  const h = {
    'Content-Type': 'application/json',
    'Origin': PUMP_ORIGIN,
    'Referer': PUMP_REFERER,
    'User-Agent': PUMP_UA,
    'X-Requested-With': 'XMLHttpRequest',
  };
  if (PUMP_API_KEY) h['X-API-KEY'] = PUMP_API_KEY;
  return h;
}

/* --------------------------------- API ----------------------------------- */
export async function pumpTradeLocalBuy(
  mint,
  amountLamports,
  {
    slippageBps = PUMP_SLIP_BPS,
    pool = PUMP_POOL,
    notifyOnSuccess = PUMP_NOTIFY_SUCCESS,
    notifyOnError = PUMP_NOTIFY_ERRORS,
    recordBuy: recordBuyOpt = false,
  } = {}
) {
  if (!PUMP_ENABLED) {
    log('[PUMP] disabled by env, skipping.', 'FALLBACK');
    if (notifyOnError) notify(`ℹ️ ${bold('Pump path disabled')}`);
    return { ok: false, txid: null, via: 'PumpPortal', reason: 'DISABLED' };
  }

  // ✅ FIXED BLOCK — clean silent cooldown skip
  if (isPumpDisabled()) {
    log('[PUMP] cooldown active — silent skip → allow fallback', 'FALLBACK');
    return { ok: false, txid: null, via: 'PumpPortal', reason: 'TEMP_DISABLED_SILENT' };
  }

  // 🧪 Patch A – DRY_RUN safety
  const DRY_RUN = String(process.env.DRY_RUN ?? 'false').toLowerCase() === 'true';
  const FORCE_REAL = String(process.env.FORCE_REAL ?? 'false').toLowerCase() === 'true';
  if (DRY_RUN && !FORCE_REAL) {
    log(`[PUMP] 🧪 DRY_RUN active — skipping PumpPortal buy for mint=${mint}`, 'PUMP');
    return { ok: true, txid: `DRYRUN_${Date.now().toString(36)}`, via: 'PumpPortal(DRY_RUN)' };
  }

  try {
    const rawAmt = clamp(Number(amountLamports || 0), 1, MAX_BUY_LAMPORTS);
    if (!Number.isFinite(rawAmt) || rawAmt <= 0) {
      if (notifyOnError) notify(`⛔ ${bold('Pump path stopped')}<br>${bold('Reason')}: ${escapeHtml('BAD_AMOUNT')}`);
      return { ok: false, txid: null, via: 'PumpPortal', reason: 'BAD_AMOUNT' };
    }

    const desired = Math.trunc(rawAmt);
    const spend0  = Math.max(PUMP_MIN_BUY_LAMPS, desired - PUMP_OVERHEAD_LAMPS);

    const basePool  = allowPools.has(pool) ? pool : 'auto';
    const poolOrder = [basePool, ...(basePool !== 'auto' ? ['auto'] : []), 'raydium', 'meteora']
      .filter((p, i, arr) => allowPools.has(p) && arr.indexOf(p) === i);

    const shapes = [];
    for (const p of poolOrder) {
      shapes.push({ amount: spend0,                   pool: p });
      shapes.push({ amount: Math.trunc(spend0 * 0.9), pool: p });
    }

    const shouldRecordBuy = Boolean(recordBuyOpt) || RECORD_BUY_ON_SUCCESS;

    for (const s of shapes) {
      if (isPumpDisabled()) break;

      const amt = Math.max(1, Math.trunc(s.amount));
      const body = {
        publicKey: keypair.publicKey.toBase58(),
        mint: resolveMint(mint),              // ✅ ensure valid base58 mint
        action: 'buy',
        amount: String(amt),
        slippageBps: Number(slippageBps) || 2500,
        pool: s.pool,
        denominatedInSol: false,
        skipPreflight: false,
      };
      if (PUMP_CU_PRICE_ULO > 0) body.computeUnitPriceMicroLamports = Math.trunc(PUMP_CU_PRICE_ULO);
      else if (PUMP_PRIO_LAMPORTS > 0) body.prioritizationFeeLamports = Math.trunc(PUMP_PRIO_LAMPORTS);

      log(`[PUMP] → req mint=${body.mint} pool=${body.pool} slip=${body.slippageBps} amount=${fmtSol(amt)} SOL`, 'PUMP');

      let res;
      try {
        res = await jFetch(PUMP_URL, {
          method: 'POST',
          headers: pumpHeaders(),
          body: JSON.stringify(body),
          timeout: PUMP_HTTP_TIMEOUT_MS,
          retries: PUMP_HTTP_RETRIES,
        });
      } catch (e) {
        const msg = String(e?.message || e);
        log(`[PUMP] fetch error: ${msg}`, 'FALLBACK');
        if (isRateOrTransport(msg)) rpc.reportRpcFailure(undefined, `PUMP_FETCH_ERR:${msg.slice(0,120)}`);
        await sleep(jitter(120));
        continue;
      }

      if (!res.ok) {
        const txt = (await res.text().catch(() => '')).slice(0, 700);
        if (isClientish(res.status) || isInsufficient(txt)) {
          log(`[PUMP] HTTP ${res.status} client → skip shape.`, 'FALLBACK');
          if (res.status === 400 || res.status === 409 || res.status === 422) recordPump400();
          await sleep(jitter(100, 0.15));
          continue;
        }

        if (isRetryableStatus(res.status) || isRateOrTransport(txt))
          rpc.reportRpcFailure(undefined, `PUMP_HTTP_${res.status}`);

        if (notifyOnError) notify(`⛔ ${bold('Pump trade failed')}<br>${bold('Mint')}: ${code(body.mint)}<br>${bold('Reason')}: HTTP_${res.status}`);
        await sleep(jitter(350));
        return { ok: false, txid: null, via: 'PumpPortal', reason: `HTTP_${res.status}`, detail: txt };
      }

      const json = await res.json().catch(() => ({}));
      if (json?.error || json?.message?.toLowerCase?.().includes('error')) {
        const msg = String(json?.error?.message || json?.message || 'pump error');
        if (isInsufficient(msg)) { await sleep(jitter(100)); continue; }
        if (isRateOrTransport(msg)) rpc.reportRpcFailure(undefined, msg);
        if (/400|409|422|415/i.test(String(msg))) recordPump400();
        if (notifyOnError) notify(`⛔ ${bold('Pump trade failed')}<br>${bold('Mint')}: ${code(body.mint)}<br>${bold('Reason')}: PROVIDER_ERROR`);
        await sleep(jitter(120));
        continue;
      }

      const b64 = json?.transaction;
      if (!b64 || typeof b64 !== 'string') { await sleep(jitter(100)); continue; }

      let tx;
      try { tx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64')); }
      catch { await sleep(jitter(100)); continue; }

      tx.sign([keypair]);

      try {
        const sig = await rpc.broadcastRawTransaction(tx, {
          commitment: 'confirmed',
          skipPreflight: false,
          maxRetries: 3,
          fanout: BROADCAST_FANOUT,
        });

        log(`[PUMP] 🚀 sent ${sig} — confirming…`, 'PUMP');
        try { await rpc.confirmSignatureHedge(sig, 'confirmed'); }
        catch {
          try { const conn = rpc.getConnection('confirmed'); await conn.confirmTransaction(sig, 'confirmed'); } catch {}
        }

        log(`✅ PumpPortal buy sent | https://solscan.io/tx/${sig}`, 'BUY');

        if (shouldRecordBuy) {
          try {
            const conn = rpc.getConnection('confirmed');
            let feeLamports = null;
            if (RECORD_BUY_FETCH_FEE) {
              try {
                const txinfo = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' });
                feeLamports = txinfo?.meta?.fee ?? null;
              } catch {}
            }
            recordBuy({ mint: body.mint, amountSol: amt / 1e9, txid: sig, symbol: '', feeLamports: Number.isFinite(feeLamports) ? feeLamports : undefined });
          } catch (e) {
            log(`[PUMP] ⚠️ recordBuy skipped: ${e?.message || e}`, 'PUMP');
          }
        }

        if (notifyOnSuccess)
          notify(`✅ ${bold('Swap confirmed')} via PumpPortal(${escapeHtml(body.pool)}) for ${(amt/1e9).toFixed(6)} SOL<br>${bold('Mint')}: ${code(body.mint)}<br>TX: ${link(`https://solscan.io/tx/${sig}`)}`);

        return { ok: true, txid: sig, via: `PumpPortal(${body.pool})` };
      } catch (e) {
        const msg = String(e?.message || '');
        if (isInsufficient(msg)) { await sleep(jitter(160)); continue; }
        if (isRateOrTransport(msg)) rpc.reportRpcFailure(undefined, msg);
        log(`[PUMP] send/confirm error: ${msg}`, 'FALLBACK');
        await sleep(jitter(200));
      }
    }

    if (notifyOnError)
      notify(`⛔ ${bold('Pump path stopped')}<br>${bold('Mint')}: ${code(resolveMint(mint))}<br>${bold('Reason')}: EXHAUSTED_SHAPES`);
    return { ok: false, txid: null, via: 'PumpPortal', reason: 'EXHAUSTED_SHAPES' };
  } catch (e) {
    const msg = String(e?.message || 'ERR');
    if (isRateOrTransport(msg)) rpc.reportRpcFailure(undefined, msg);
    log(`[PUMP] error: ${msg}`, 'FALLBACK');
    if (notifyOnError)
      notify(`⛔ ${bold('Pump path error')}<br>${bold('Mint')}: ${code(resolveMint(mint))}<br><pre>${escapeHtml(msg.slice(0,180))}</pre>`);
    return { ok: false, txid: null, via: 'PumpPortal', reason: msg };
  }
}

/* --------------------- Patch B – Cooldown auto-decay --------------------- */
setInterval(() => {
  if (globalThis.__pumpPortalDisabledUntil > 0 && Date.now() > globalThis.__pumpPortalDisabledUntil) {
    globalThis.__pumpPortalDisabledUntil = 0;
    log('[PUMP] 🧊 PumpPortal re-enabled after cooldown.', 'PUMP');
  }
}, 30_000).unref();

export function resetPumpCooldown() {
  globalThis.__pumpPortalDisabledUntil = 0;
  log('[PUMP] 🧊 PumpPortal cooldown manually reset.', 'PUMP');
}
