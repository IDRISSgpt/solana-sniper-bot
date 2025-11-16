// File: bot/utils/jupiterUltra.mjs
// Purpose: Jupiter Ultra helper — fetch holdings + create/execute orders
// 2025-11 fixed edition — correct x-api-key header + unified env key rotation

import dotenv from 'dotenv';
dotenv.config();

import fetch from 'node-fetch';
import { log as _log } from './logger.mjs';
import { getJupBaseUrl, getJupHeaders, JUP_KEYS } from './env.mjs';
import { withJupQuota, isJupCooling } from './rateLimiters.mjs';

const log = (...a) => (_log ? _log(...a) : console.log(...a));

/* ──────────────────────────────────────────────────────────────── */
/* ENV + routing                                                   */
/* ──────────────────────────────────────────────────────────────── */
const DRY_RUN = String(process.env.DRY_RUN || '').toLowerCase() === 'true';
const OWNER = process.env.WALLET_PUBLIC_KEY || 'unknown';

const BASE_ULTRA = (typeof getJupBaseUrl === 'function'
  ? getJupBaseUrl('ULTRA')
  : process.env.ULTRA_BASE_URL || 'https://api.jup.ag/ultra'
).replace(/\/$/, '');

let keyCursor = 0;
function nextUltraKey() {
  if (!Array.isArray(JUP_KEYS) || !JUP_KEYS.length) return process.env.ULTRA_API_KEY || '';
  const k = JUP_KEYS[keyCursor % JUP_KEYS.length];
  keyCursor++;
  return k;
}

function ultraHeaders() {
  const h =
    typeof getJupHeaders === 'function'
      ? getJupHeaders('ULTRA')
      : { accept: 'application/json', 'user-agent': 'solana-sniper-bot/1.0' };

  const key = nextUltraKey() || process.env.ULTRA_API_KEY;
  if (key) h['x-api-key'] = key; // ✅ FIXED (was X-API-KEY)
  return h;
}

/* ──────────────────────────────────────────────────────────────── */
/* Utility: sleep + fetch retry                                     */
/* ──────────────────────────────────────────────────────────────── */
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function retryFetch(url, opts, retries = 2, tag = 'ULTRA') {
  for (let i = 0; i <= retries; i++) {
    try {
      const t0 = Date.now();
      const res = await fetch(url, opts);
      const text = await res.text();
      const ms = Date.now() - t0;

      if (res.ok) {
        try { return { ok: true, status: res.status, body: JSON.parse(text) }; }
        catch { return { ok: true, status: res.status, bodyText: text }; }
      }

      log(`[${tag}] ⚠️ ${res.status} attempt=${i+1} body=${text.slice(0,200)}`);
      if (i < retries) await sleep(400 * (i+1));

    } catch (err) {
      log(`[${tag}] ⚠️ fetch error: ${err?.message}`);
      if (i < retries) await sleep(600 * (i+1));
    }
  }
  return { ok: false, error: 'exhausted retries' };
}

/* ──────────────────────────────────────────────────────────────── */
/* Fetch token accounts                                             */
/* ──────────────────────────────────────────────────────────────── */
async function getOwnerTokenAccounts(owner) {
  if (!owner) return [];
  const rpcUrl =
    process.env.HELIUS_RPC ||
    process.env.SOLANA_RPC_URL ||
    'https://api.mainnet-beta.solana.com';

  const body = {
    jsonrpc: "2.0",
    id: 1,
    method: "getTokenAccountsByOwner",
    params: [
      owner,
      { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" },
      { encoding: "jsonParsed" }
    ]
  };

  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeout: 8000,
    });
    const j = await res.json();
    return Array.isArray(j?.result?.value) ? j.result.value.map(v => v.pubkey) : [];
  } catch (err) {
    log(`[ULTRA] ⚠️ token account fetch error: ${err?.message}`);
    return [];
  }
}

/* ──────────────────────────────────────────────────────────────── */
/* Holdings lookup                                                  */
/* ──────────────────────────────────────────────────────────────── */
export async function ultraGetHoldingsForOwner(owner = OWNER) {
  if (isJupCooling()) return { ok: false, cooling: true };

  const headers = { ...ultraHeaders(), 'Content-Type': 'application/json' };
  const accounts = (await getOwnerTokenAccounts(owner)).slice(0, Number(process.env.ULTRA_HOLDINGS_MAX_TOKEN_ACCOUNTS || 40));

  if (!accounts.length) return { ok: false, error: 'no_token_accounts_found' };

  const url = `${BASE_ULTRA}/v1/portfolio`;
  const payload = { owner, tokenAccountAddresses: accounts };

  return withJupQuota(() =>
    retryFetch(url, { method: 'POST', headers, body: JSON.stringify(payload), timeout: 15000 }, 1, 'ULTRA')
  );
}

/* ──────────────────────────────────────────────────────────────── */
/* Order creation / execution                                       */
/* ──────────────────────────────────────────────────────────────── */
export async function ultraCreateOrder(payload) {
  return withJupQuota(async () => {
    if (DRY_RUN) return { ok: true, dryRun: true };
    const url = `${BASE_ULTRA}/v1/order`;
    return retryFetch(url, { method: 'POST', headers: { ...ultraHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }, 1, 'ULTRA');
  });
}

export async function ultraExecuteOrder(orderId) {
  return withJupQuota(async () => {
    if (DRY_RUN) return { ok: true, dryRun: true };
    const url = `${BASE_ULTRA}/v1/execute/${orderId}`;
    return retryFetch(url, { method: 'POST', headers: ultraHeaders() }, 1, 'ULTRA');
  });
}

export default {
  ultraGetHoldingsForOwner,
  ultraCreateOrder,
  ultraExecuteOrder,
};
