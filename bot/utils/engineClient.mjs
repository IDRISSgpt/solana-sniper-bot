// File: bot/utils/engineClient.mjs
// Jito Engine client — JSON-RPC sendBundle wrapper with rate limiting + retries.
//
// ENV:
//  - JITO_ENGINE_BASE_URL (required, e.g. https://mainnet.block-engine.jito.wtf)
//  - JITO_ENGINE_BUNDLES_PATH (optional, default '/api/v1/bundles')
//  - JITO_ENGINE_UUID | JITO_ENGINE_API_KEY | JITO_ENGINE_AUTH (optional) → x-jito-auth
//  - JITO_ENGINE_MAX_RPS (optional, default 5)
//  - JITO_ENGINE_TIMEOUT_MS (optional, default 5000)
//  - JITO_ENGINE_MAX_ATTEMPTS (optional, default 6)
//  - JITO_ENGINE_DEBUG (optional, 'true' to log header + URL)
//  - JITO_ENGINE_HEADERS_JSON (optional, JSON of extra headers to merge)
//
// Patch highlights:
//  - Accepts base64 **and** base64url tx strings; normalizes & pads safely.
//  - Optional extra headers through JITO_ENGINE_HEADERS_JSON.
//  - Exported isConfigured() for quick readiness checks.
//  - Slightly improved retry heuristics & jittered backoff.

import './env.mjs'; // ensure root .env is loaded
import dotenv from 'dotenv';
dotenv.config();

const BASE = String(process.env.JITO_ENGINE_BASE_URL || '').replace(/\/+$/, '');
const PATH = process.env.JITO_ENGINE_BUNDLES_PATH || '/api/v1/bundles';
const URL  = `${BASE}${PATH}`;
export const ENGINE_URL = URL; // handy for diagnostics

const AUTH =
  process.env.JITO_ENGINE_AUTH ||
  process.env.JITO_ENGINE_UUID ||
  process.env.JITO_ENGINE_API_KEY ||
  ''; // optional

const MAX_RPS       = Math.max(1, Number(process.env.JITO_ENGINE_MAX_RPS || 5));
const TIMEOUT_MS    = Math.max(1000, Number(process.env.JITO_ENGINE_TIMEOUT_MS || 5000));
const MAX_ATTEMPTS  = Math.max(1, Number(process.env.JITO_ENGINE_MAX_ATTEMPTS || 6));
const DEBUG         = String(process.env.JITO_ENGINE_DEBUG || 'false').toLowerCase() === 'true';

let EXTRA_HEADERS = {};
try {
  if (process.env.JITO_ENGINE_HEADERS_JSON) {
    const j = JSON.parse(process.env.JITO_ENGINE_HEADERS_JSON);
    if (j && typeof j === 'object') EXTRA_HEADERS = j;
  }
} catch { /* ignore bad JSON */ }

if (!BASE) {
  console.warn('[engineClient] JITO_ENGINE_BASE_URL not set. Client will throw on use.');
}

if (typeof fetch !== 'function') {
  throw new Error('[engineClient] global fetch not found. Use Node 18+ or polyfill fetch.');
}

export function isConfigured() {
  return !!BASE;
}

let _lastSendTs = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rateLimit() {
  const minGap = 1000 / MAX_RPS;
  const now = Date.now();
  const wait = Math.max(0, _lastSendTs + minGap - now);
  if (wait > 0) await sleep(wait);
  _lastSendTs = Date.now();
}

function buildHeaders() {
  const h = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'Accept-Encoding': 'gzip, deflate',
    'User-Agent': 'solana-sniper-bot/engine-client',
    ...EXTRA_HEADERS,
  };
  if (AUTH) h['x-jito-auth'] = AUTH;
  return h;
}

function buildPayload(transactions = [], opts = {}) {
  // JSON-RPC 2.0: params → [ [base64Tx...], { encoding:'base64', ...opts } ]
  const encodingObj = { encoding: 'base64', ...opts };
  return {
    jsonrpc: '2.0',
    id: Date.now(),
    method: 'sendBundle',
    params: [transactions, encodingObj],
  };
}

async function postJson(payload, signal) {
  const res = await fetch(URL, {
    method: 'POST',
    headers: buildHeaders(),
    body: JSON.stringify(payload),
    signal,
  });
  const text = await res.text().catch(() => '');
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text || null; }
  return { res, body, text };
}

// --- Encoding helpers (accept base64 OR base64url) ---
const reB64Std = /^[A-Za-z0-9+/=]+$/;
const reB64Url = /^[A-Za-z0-9\-_]+={0,2}$/;

function toBase64Standard(s) {
  // convert base64url -> base64
  let t = s.replace(/-/g, '+').replace(/_/g, '/');
  // pad '=' to multiple of 4
  const pad = t.length % 4;
  if (pad === 2) t += '==';
  else if (pad === 3) t += '=';
  else if (pad !== 0) {
    // Non standard length; let the endpoint error out
  }
  return t;
}

function normalizeTxB64(s) {
  const str = String(s || '');
  if (reB64Std.test(str)) return str;
  if (reB64Url.test(str)) return toBase64Standard(str);
  // Allow a last chance: strip whitespace then retry
  const clean = str.replace(/\s+/g, '');
  if (reB64Std.test(clean)) return clean;
  if (reB64Url.test(clean)) return toBase64Standard(clean);
  return null;
}

// Some Jito JSON-RPC errors warrant retry even if HTTP status is 200.
function isRetryableJsonRpcError(body) {
  try {
    const code = body?.error?.code;
    // Busy / queue / overload codes seen in the wild
    return code === -32097 || code === -32005 || code === -32002 || code === -32098;
  } catch { return false; }
}

function isRetryableHttpStatus(status) {
  return status === 429 || status === 425 || (status >= 500 && status < 600);
}

function isTransientErr(e) {
  const s = String(e && (e.code || e.message || e)).toUpperCase();
  return /ECONNRESET|ETIMEDOUT|ESOCKETTIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ABORTERROR|TIMEOUT/.test(s);
}

function backoffMs(attempt) {
  // Exponential backoff with jitter, capped
  const base = 250; // ms
  const exp = Math.min(8, attempt - 1); // cap growth
  const raw = base * Math.pow(2, exp);
  const jitter = Math.floor(Math.random() * 250);
  return Math.min(4000, raw + jitter); // cap at 4s between attempts
}

function pickSigAndId(body) {
  try {
    const r = body?.result ?? body;
    const signature =
      r?.signature || r?.sig || r?.txid || r?.txId || (typeof r === 'string' ? r : null) || null;
    const bundleId =
      r?.bundleId || r?.id || body?.id || null;
    return { signature, bundleId };
  } catch { return { signature: null, bundleId: null }; }
}

/**
 * Submit a bundle via sendBundle.
 * @param {string[]} transactions base64 or base64url strings
 * @param {object} opts JSON-RPC options (encoding will be forced to 'base64')
 * @returns {Promise<{ ok, attempt, status?, body?, text?, error?, signature?, bundleId? }>}
 */
export async function submitBundleRpc(transactions = [], opts = {}) {
  if (!BASE) throw new Error('[engineClient] JITO_ENGINE_BASE_URL missing');
  if (!Array.isArray(transactions)) throw new TypeError('transactions must be an array of base64 strings');
  if (transactions.length === 0) return { ok: false, attempt: 0, status: 400, error: 'NO_TRANSACTIONS' };

  // Normalize encodings (accept base64url and whitespace)
  const norm = [];
  for (const t of transactions) {
    const s = normalizeTxB64(t);
    if (!s) return { ok: false, attempt: 0, status: 400, error: 'BAD_TRANSACTIONS_ENCODING' };
    norm.push(s);
  }

  if (DEBUG) {
    console.log(`[engineClient] URL=${URL} auth=${AUTH ? 'x-jito-auth set' : 'none'} txs=${norm.length}`);
  }

  await rateLimit();

  let attempt = 0;
  let lastErr = null;

  while (attempt < MAX_ATTEMPTS) {
    attempt++;
    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), TIMEOUT_MS) : null;

      const payload = buildPayload(norm, opts);
      const { res, body, text } = await postJson(payload, controller?.signal);

      if (timer) clearTimeout(timer);

      // Treat JSON-RPC errors as failure even when HTTP 2xx
      if (res.status >= 200 && res.status < 300) {
        if (body?.error) {
          if (isRetryableJsonRpcError(body) && attempt < MAX_ATTEMPTS) {
            const wait = backoffMs(attempt);
            if (DEBUG) console.warn(`[engineClient] attempt ${attempt} JSON-RPC ${body.error.code}: retrying in ${wait}ms`);
            await sleep(wait);
            continue;
          }
          return { ok: false, attempt, status: res.status, body, text, error: body.error?.message || 'JSON_RPC_ERROR' };
        }
        const { signature, bundleId } = pickSigAndId(body);
        return { ok: true, attempt, status: res.status, body, text, signature, bundleId };
      }

      // HTTP retryables
      if (isRetryableHttpStatus(res.status) && attempt < MAX_ATTEMPTS) {
        const wait = backoffMs(attempt);
        if (DEBUG) console.warn(`[engineClient] attempt ${attempt} HTTP ${res.status}: retrying in ${wait}ms`);
        await sleep(wait);
        continue;
      }

      // Non-retryable HTTP failure
      return { ok: false, attempt, status: res.status, body, text, error: `HTTP_${res.status}` };

    } catch (err) {
      lastErr = err;
      if (attempt >= MAX_ATTEMPTS || !isTransientErr(err)) break;
      const wait = backoffMs(attempt);
      if (DEBUG) console.warn(`[engineClient] attempt ${attempt} exception: ${String(err)}; retrying in ${wait}ms`);
      await sleep(wait);
    }
  }

  return { ok: false, attempt: MAX_ATTEMPTS, error: lastErr ? String(lastErr) : 'UNKNOWN_ERROR' };
}

export default { submitBundleRpc, isConfigured, ENGINE_URL };
