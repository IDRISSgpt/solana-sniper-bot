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
// Patch:
// - Use `timeout` (not `timeoutMs`) for jFetch (aligns with http.mjs).
// - Confirm via `confirmSignatureHedge(sig, 'confirmed')` (aligns with jupClient).
// - Minor hardening/cleanup; no behavior surprises for upstream callers.

import dotenv from 'dotenv';
dotenv.config();

import { VersionedTransaction } from '@solana/web3.js';
import { getKeypair } from './wallet.mjs';
import { jFetch } from './http.mjs';
import { log } from './logger.mjs';
import {
  getConnection,
  reportRpcFailure,
  broadcastRawTransaction,
  confirmSignatureHedge,
} from './rpcRouter.mjs'; // pooled broadcast + hedged confirm
import { recordBuy } from './pnlTracker.mjs';
import './telegramBot.mjs'; // initializes globalThis.sendTelegramMessage

/* ------------------------------- Config ---------------------------------- */

const keypair = getKeypair();

const PUMP_ENABLED  = String(process.env.PUMP_ENABLED ?? 'true') === 'true';
const PUMP_URL      = (process.env.PUMP_PORTAL_URL?.trim()) || 'https://pumpportal.fun/api/trade-local';

const PUMP_SLIP_BPS = Number.isFinite(Number(process.env.PUMP_SLIPPAGE_BPS))
  ? Number(process.env.PUMP_SLIPPAGE_BPS)
  : 2500;

const PUMP_CU_PRICE_ULO    = Number(process.env.PUMP_CU_PRICE_ULO ?? 0);
const PUMP_PRIO_LAMPORTS   = Number(process.env.PUMP_PRIORITY_FEE_LAMPORTS ?? 0);
const PUMP_POOL            = (process.env.PUMP_POOL ?? 'auto').toLowerCase();

const MAX_BUY_LAMPORTS     = Number(process.env.PUMP_MAX_BUY_LAMPORTS ?? 5e9);
const PUMP_OVERHEAD_LAMPORTS  = Number(process.env.PUMP_OVERHEAD_LAMPORTS ?? 2_600_000);
const PUMP_MIN_BUY_SOL     = Number(process.env.PUMP_MIN_BUY_SOL ?? 0.01);
const PUMP_MIN_BUY_LAMPS   = Math.max(1, Math.trunc(PUMP_MIN_BUY_SOL * 1e9));

const PUMP_HTTP_TIMEOUT_MS = Number(process.env.PUMP_HTTP_TIMEOUT_MS ?? process.env.HTTP_TIMEOUT_MS ?? 9000);
const PUMP_HTTP_RETRIES    = Number(process.env.PUMP_HTTP_RETRIES ?? process.env.HTTP_RETRIES ?? 1);

// Optional hardening headers
const PUMP_ORIGIN   = process.env.PUMP_ORIGIN   || 'https://pump.fun';
const PUMP_REFERER  = process.env.PUMP_REFERER  || 'https://pump.fun/';
const PUMP_UA       = process.env.PUMP_USER_AGENT || 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36';
const PUMP_API_KEY  = process.env.PUMP_API_KEY || '';

const PUMP_NOTIFY_SUCCESS = String(process.env.PUMP_NOTIFY_SUCCESS ?? 'false') === 'true';
const PUMP_NOTIFY_ERRORS  = String(process.env.PUMP_NOTIFY_ERRORS  ?? 'false') === 'true';

const RECORD_BUY_ON_SUCCESS = String(process.env.RECORD_BUY_ON_SUCCESS ?? 'false') === 'true';
const RECORD_BUY_FETCH_FEE  = String(process.env.RECORD_BUY_FETCH_FEE  ?? 'true') === 'true';

// Broadcast fanout (fallback to RPC_BROADCAST_FANOUT, default 2)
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

  try {
    const rawAmt = clamp(Number(amountLamports || 0), 1, MAX_BUY_LAMPORTS);
    if (!Number.isFinite(rawAmt) || rawAmt <= 0) {
      if (notifyOnError) notify(`⛔ ${bold('Pump path stopped')}\n${bold('Reason')}: ${escapeHtml('BAD_AMOUNT')}`);
      return { ok: false, txid: null, via: 'PumpPortal', reason: 'BAD_AMOUNT' };
    }

    const desired = Math.trunc(rawAmt);
    const spend0  = Math.max(PUMP_MIN_BUY_LAMPS, desired - PUMP_OVERHEAD_LAMPORTS);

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
      const amt = Math.max(1, Math.trunc(s.amount));
      const body = {
        publicKey: keypair.publicKey.toBase58(),
        mint,
        action: 'buy',
        amount: String(amt),
        slippageBps: Number(slippageBps) || 2500,
        pool: s.pool,
        denominatedInSol: false,
        skipPreflight: false,
      };
      if (PUMP_CU_PRICE_ULO > 0) body.computeUnitPriceMicroLamports = Math.trunc(PUMP_CU_PRICE_ULO);
      else if (PUMP_PRIO_LAMPORTS > 0) body.prioritizationFeeLamports = Math.trunc(PUMP_PRIO_LAMPORTS);

      log(
        `[PUMP] → req mint=${mint} pool=${body.pool} slip=${body.slippageBps} ` +
        `prio=${PUMP_CU_PRICE_ULO || PUMP_PRIO_LAMPORTS || 'auto'} amount=${fmtSol(amt)} SOL`,
        'PUMP'
      );

      const res = await jFetch(PUMP_URL, {
        method: 'POST',
        headers: pumpHeaders(),
        body: JSON.stringify(body),
        timeout: PUMP_HTTP_TIMEOUT_MS,   // ✅ align with http.mjs option name
        retries: PUMP_HTTP_RETRIES,
      });

      if (!res.ok) {
        const txt = (await res.text().catch(() => '')).slice(0, 700);

        if (isClientish(res.status) || isInsufficient(txt)) {
          log(`[PUMP] HTTP ${res.status} — trying next shape/pool. Body: ${txt}`, 'FALLBACK');
          await sleep(jitter(150));
          continue;
        }

        if (isRetryableStatus(res.status) || isRateOrTransport(txt)) {
          reportRpcFailure(undefined, `PUMP_HTTP_${res.status}`);
        }

        log(`[PUMP] HTTP ${res.status}. Body: ${txt}`, 'FALLBACK');
        if (notifyOnError) {
          const reason = `HTTP_${res.status}`;
          notify(`⛔ ${bold('Pump trade failed')}<br>${bold('Mint')}: ${code(mint)}<br>${bold('Reason')}: ${escapeHtml(reason)}`);
        }
        return { ok: false, txid: null, via: 'PumpPortal', reason: `HTTP_${res.status}`, detail: txt };
      }

      const json = await res.json().catch(() => ({}));
      if (json?.error || json?.message?.toLowerCase?.().includes('error')) {
        const msg = String(json?.error?.message || json?.message || 'pump error');
        if (isInsufficient(msg)) {
          log(`[PUMP] provider says insufficient — trying smaller.`, 'FALLBACK');
          await sleep(jitter(150));
          continue;
        }
        if (isRateOrTransport(msg)) reportRpcFailure(undefined, msg);
        log(`[PUMP] provider error: ${msg}`, 'FALLBACK');
        if (notifyOnError) {
          notify(`⛔ ${bold('Pump trade failed')}<br>${bold('Mint')}: ${code(mint)}<br>${bold('Reason')}: ${escapeHtml('PROVIDER_ERROR')}`);
        }
        return { ok: false, txid: null, via: 'PumpPortal', reason: 'PROVIDER_ERROR', detail: msg };
      }

      const b64 = json?.transaction;
      if (!b64 || typeof b64 !== 'string') {
        log('[PUMP] no transaction in response — trying next shape/pool', 'FALLBACK');
        await sleep(jitter(150));
        continue;
      }

      let tx;
      try {
        tx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));
      } catch (e) {
        log(`[PUMP] deserialize error: ${e?.message || e} — trying next shape/pool`, 'FALLBACK');
        await sleep(jitter(150));
        continue;
      }

      tx.sign([keypair]);

      try {
        const sig = await broadcastRawTransaction(tx, {
          commitment: 'confirmed',
          skipPreflight: false,
          maxRetries: 3,
          fanout: BROADCAST_FANOUT,  // multi-RPC fanout
        });

        log(`[PUMP] 🚀 sent ${sig} — confirming…`, 'PUMP');

        // Hedged confirmation (use same signature form as jupClient)
        await confirmSignatureHedge(sig, 'confirmed');

        log(`✅ PumpPortal buy sent | https://solscan.io/tx/${sig}`, 'BUY');

        try {
          if (shouldRecordBuy) {
            // fresh connection only for fee fetch
            const conn = getConnection('confirmed');
            let feeLamports = null;
            if (RECORD_BUY_FETCH_FEE) {
              try {
                const txinfo = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' });
                feeLamports = txinfo?.meta?.fee ?? null;
              } catch {}
            }
            recordBuy({ mint, amountSol: amt / 1e9, txid: sig, symbol: '', feeLamports: Number.isFinite(feeLamports) ? feeLamports : undefined });
          }
        } catch (e) {
          log(`[PUMP] ⚠️ recordBuy skipped: ${e?.message || e}`, 'PUMP');
        }

        if (notifyOnSuccess) {
          notify(`✅ ${bold('Swap confirmed')} via PumpPortal(${escapeHtml(body.pool)}) for ${escapeHtml((amt/1e9).toFixed(6))} SOL
${bold('Mint')}: ${code(mint)}
TX: ${link(`https://solscan.io/tx/${sig}`)}`);
        }

        return { ok: true, txid: sig, via: `PumpPortal(${body.pool})` };
      } catch (e) {
        const msg = String(e?.message || '');
        if (isInsufficient(msg)) {
          log('[PUMP] send/confirm insufficient lamports — trying smaller.', 'FALLBACK');
          await sleep(jitter(200));
          continue;
        }
        if (isRateOrTransport(msg)) reportRpcFailure(undefined, msg);
        log(`[PUMP] send/confirm error: ${msg}`, 'FALLBACK');
        await sleep(jitter(200));
      }
    }

    if (notifyOnError) {
      notify(`⛔ ${bold('Pump path stopped')}<br>${bold('Mint')}: ${code(mint)}<br>${bold('Reason')}: ${escapeHtml('EXHAUSTED_SHAPES')}`);
    }
    return { ok: false, txid: null, via: 'PumpPortal', reason: 'EXHAUSTED_SHAPES' };
  } catch (e) {
    const msg = String(e?.message || 'ERR');
    if (isRateOrTransport(msg)) reportRpcFailure(undefined, msg);
    log(`[PUMP] error: ${msg}`, 'FALLBACK');
    if (notifyOnError) {
      notify(`⛔ ${bold('Pump path error')}<br>${bold('Mint')}: ${code(mint)}<br><pre>${escapeHtml(msg.slice(0,180))}</pre>`);
    }
    return { ok: false, txid: null, via: 'PumpPortal', reason: msg };
  }
}
