// File: bot/utils/http.mjs
// Purpose: Resilient HTTP wrapper (Pro-tier aware)
//
// 2025-10 PATCH (Finalized):
// • Jupiter Pro/Ultra aware → uses makeJupHeaders() from jupBase.mjs
// • Broader host detection (api.jup.ag / ultra / lite / quote-api)
// • Exported applyJupHeaders() helper for shared header injection
// • Safe JSON parsing (no JSON.parseSafe dependency)
// • Fully backward-compatible (same cooldowns, retry, quotas)

import http from 'http';
import https from 'https';
import { makeJupHeaders } from './jupBase.mjs';

/* ---------------- Tunables ---------------- */
const DEFAULT_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS ?? 8000);
const DEFAULT_RETRIES = Number(process.env.HTTP_RETRIES ?? 2);
const WARN_WINDOW_MS = Number(process.env.HTTP_WARN_WINDOW_MS ?? 10_000);

const JUP_MIN_INTERVAL_MS = Number(process.env.JUP_MIN_INTERVAL_MS ?? 250);
const DS_MIN_INTERVAL_MS = Number(process.env.DS_MIN_INTERVAL_MS ?? 1500);
const HELIUS_MIN_INTERVAL_MS = Number(process.env.HELIUS_MIN_INTERVAL_MS ?? 200);
const JITO_MIN_INTERVAL_MS = Number(process.env.JITO_MIN_INTERVAL_MS ?? 250);
const OTHER_MIN_INTERVAL_MS = Number(process.env.OTHER_MIN_INTERVAL_MS ?? 250);

const JUP_MAX_PARALLEL = Math.max(1, Number(process.env.JUP_MAX_PARALLEL ?? 2));
const DS_MAX_PARALLEL = Math.max(1, Number(process.env.DS_MAX_PARALLEL ?? 1));
const HELIUS_MAX_PARALLEL = Math.max(1, Number(process.env.HELIUS_MAX_PARALLEL ?? 4));
const JITO_MAX_PARALLEL = Math.max(1, Number(process.env.JITO_MAX_PARALLEL ?? 2));
const OTHER_MAX_PARALLEL = Math.max(1, Number(process.env.OTHER_MAX_PARALLEL ?? 4));

const COOLDOWN_JUP_MS = Number(process.env.HTTP_COOLDOWN_JUP_MS ?? 60_000);
const COOLDOWN_DEX_MS = Number(process.env.HTTP_COOLDOWN_DEX_MS ?? 12_000);
const COOLDOWN_HELIUS_MS = Number(process.env.HTTP_COOLDOWN_HELIUS_MS ?? 30_000);
const COOLDOWN_JITO_MS = Number(process.env.COOLDOWN_JITO_MS ?? 15_000);
const COOLDOWN_OTHER_MS = Number(process.env.HTTP_COOLDOWN_OTHER_MS ?? 5_000);
const UA = String(process.env.HTTP_UA || 'solana-sniper-bot/1.0 (+undici)');

/* ---------------- Agents ---------------- */
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16 });
const defaultAgent = (parsed) => (parsed.protocol === 'http:' ? httpAgent : httpsAgent);

/* ---------------- Host classification ---------------- */
function hostFrom(input) {
  try { return new URL(String(input)).host; } catch { return ''; }
}
function isJupHost(h) {
  const x = String(h).toLowerCase();
  return x.endsWith('jup.ag') || x.includes('.jup.ag');
}
function isDexHost(h) { return String(h).toLowerCase().includes('dexscreener'); }
function isHeliusHost(h) { return String(h).toLowerCase().includes('helius'); }
function isJitoHost(h) { return /jito\.wtf|block-engine\.jito/i.test(String(h)); }

function groupFromHost(h) {
  if (isJupHost(h)) return 'JUPITER';
  if (isDexHost(h)) return 'DEX';
  if (isHeliusHost(h)) return 'HELIUS';
  if (isJitoHost(h)) return 'JITO';
  return 'OTHER';
}
function cooldownForHost(h) {
  if (isJupHost(h)) return COOLDOWN_JUP_MS;
  if (isDexHost(h)) return COOLDOWN_DEX_MS;
  if (isHeliusHost(h)) return COOLDOWN_HELIUS_MS;
  if (isJitoHost(h)) return COOLDOWN_JITO_MS;
  return COOLDOWN_OTHER_MS;
}
function minIntervalFor(g) {
  switch ((g || 'OTHER').toUpperCase()) {
    case 'JUPITER': return JUP_MIN_INTERVAL_MS;
    case 'DEX': return DS_MIN_INTERVAL_MS;
    case 'HELIUS': return HELIUS_MIN_INTERVAL_MS;
    case 'JITO': return JITO_MIN_INTERVAL_MS;
    default: return OTHER_MIN_INTERVAL_MS;
  }
}
function maxParallelFor(g) {
  switch ((g || 'OTHER').toUpperCase()) {
    case 'JUPITER': return JUP_MAX_PARALLEL;
    case 'DEX': return DS_MAX_PARALLEL;
    case 'HELIUS': return HELIUS_MAX_PARALLEL;
    case 'JITO': return JITO_MAX_PARALLEL;
    default: return OTHER_MAX_PARALLEL;
  }
}

/* ---------------- Cooldowns ---------------- */
const cooldownUntil = new Map();
const lastWarn = new Map();
const inflight = new Map();
const lastCall = new Map();
const now = () => Date.now();
export const sleep = (ms = 1000) => new Promise((r) => setTimeout(r, ms));
function warnHost(h, tag, msg) {
  const key = `${h}|${tag}`;
  const t0 = lastWarn.get(key) || 0;
  if (now() - t0 > WARN_WINDOW_MS) {
    console.warn(`[HTTP][${tag}] ${h} ${msg}`);
    lastWarn.set(key, now());
  }
}
async function waitIfCooling(h, tag) {
  const until = cooldownUntil.get(h) || 0;
  const left = until - now();
  if (left > 0) {
    warnHost(h, tag, `cooling ${Math.round(left / 1000)}s`);
    await sleep(left);
  }
}
function startCooldown(h, tag, ms, reason = '429') {
  const until = Math.max(cooldownUntil.get(h) || 0, now() + ms);
  cooldownUntil.set(h, until);
  warnHost(h, tag, `cooling ${Math.round(ms / 1000)}s (${reason})`);
}

/* ---------------- Quota gates ---------------- */
async function enterQuota(group) {
  const g = (group || 'OTHER').toUpperCase();
  const maxP = maxParallelFor(g), minI = minIntervalFor(g);
  while (true) {
    const cur = inflight.get(g) || 0;
    if (cur < maxP) { inflight.set(g, cur + 1); break; }
    await sleep(20);
  }
  const last = lastCall.get(g) || 0, elapsed = now() - last;
  if (elapsed < minI) await sleep(minI - elapsed);
  lastCall.set(g, now());
  let released = false;
  return () => {
    if (!released) {
      released = true;
      inflight.set(g, Math.max(0, (inflight.get(g) || 1) - 1));
    }
  };
}

/* ---------------- Retry helpers ---------------- */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 522, 524, 599]);
const RETRYABLE_ERROR_RE = /(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETRESET|EHOSTUNREACH|ECONNREFUSED|EPROTO|ECONNABORTED|UND_ERR|timeout)/i;
const parseRetryAfterMs = (r) => {
  try {
    const h = r.headers?.get?.('retry-after');
    if (!h) return 0;
    const n = Number(h);
    if (!isNaN(n)) return n * 1000;
    const d = Date.parse(h);
    return d - Date.now();
  } catch { return 0; }
};
const backoff = (n) => Math.min(800, 80 * n) + Math.floor(Math.random() * 250);

/* ---------------- Header utilities ---------------- */
function makeHeaders(h = {}) {
  const hdrs = new Headers(h);
  if (!hdrs.has('accept')) hdrs.set('accept', 'application/json,text/plain,*/*');
  if (!hdrs.has('user-agent')) hdrs.set('user-agent', UA);
  return hdrs;
}

export function applyJupHeaders(hdrs) {
  try {
    const jh = makeJupHeaders(false);
    if (jh instanceof Headers) {
      jh.forEach((v, k) => { if (!hdrs.has(k)) hdrs.set(k, v); });
    } else if (typeof jh === 'object') {
      for (const [k, v] of Object.entries(jh)) if (!hdrs.has(k)) hdrs.set(k, v);
    }
  } catch {}
}

/* ---------------- jFetch core ---------------- */
export async function jFetch(url, init = {}) {
  const timeoutMs = Number(init.timeoutMs ?? init.timeout ?? DEFAULT_TIMEOUT_MS);
  const retries = Number(init.retries ?? DEFAULT_RETRIES);
  const hdrs = makeHeaders(init.headers);
  const host = hostFrom(url);
  const group = (init.domain || groupFromHost(host)).toUpperCase();
  const tag = String(init.tag || group).toUpperCase();

  if (isJupHost(host)) applyJupHeaders(hdrs);

  if (isJupHost(host) && String(process.env.NO_JUPITER).toLowerCase() === 'true') {
    warnHost(host, tag, 'blocked (NO_JUPITER=true)');
    return new Response('{"skipped":"jup_disabled"}', {
      status: 204,
      headers: { 'content-type': 'application/json' },
    });
  }

  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const release = await enterQuota(group);
    await waitIfCooling(host, tag);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);

    try {
      const res = await fetch(url, { ...init, headers: hdrs, signal: ctrl.signal });
      clearTimeout(timer);
      release();

      if (res.ok || (res.status >= 300 && res.status < 400) ||
          (res.status >= 400 && !RETRYABLE_STATUS.has(res.status))) return res;

      if (RETRYABLE_STATUS.has(res.status)) {
        if (res.status === 429) {
          const ra = parseRetryAfterMs(res);
          const cd = Math.max(ra, cooldownForHost(host));
          startCooldown(host, tag, cd, 'HTTP429');
        }
        if (attempt < retries) { await sleep(backoff(attempt + 1)); continue; }
      }
      return res;
    } catch (e) {
      clearTimeout(timer);
      release();
      lastErr = e;
      const msg = String(e?.message || '');
      if (RETRYABLE_ERROR_RE.test(msg)) {
        startCooldown(host, tag, Math.max(800, 0.2 * cooldownForHost(host)), 'network');
        if (attempt < retries) { await sleep(backoff(attempt + 1)); continue; }
      }
      throw e;
    }
  }
  throw lastErr ?? new Error('jFetch unknown error');
}

/* ---------------- Convenience wrappers ---------------- */
export async function jFetchJson(url, init = {}) {
  const res = await jFetch(url, init);
  const text = await res.text().catch(() => '');
  let json = null;
  try { if (text) json = JSON.parse(text); } catch {}
  return { ok: res.ok, status: res.status, json, text, res, url: res.url || String(url) };
}

export async function jPostJson(url, bodyObj, init = {}) {
  const headers = makeHeaders({ 'Content-Type': 'application/json', ...(init.headers || {}) });
  const res = await jFetch(url, { method: 'POST', ...init, headers, body: JSON.stringify(bodyObj ?? {}) });
  const txt = await res.text().catch(() => '');
  let json = null;
  try { if (txt) json = JSON.parse(txt); } catch {}
  return { ok: res.ok, status: res.status, json, text: txt, res, url: res.url || String(url) };
}

export async function jFetchText(url, init = {}) {
  const r = await jFetch(url, init);
  return { ok: r.ok, status: r.status, text: await r.text(), res: r, url: r.url || String(url) };
}
export async function jFetchHead(url, init = {}) {
  const r = await jFetch(url, { ...init, method: 'HEAD' });
  return { ok: r.ok, status: r.status, res: r, url: r.url || String(url) };
}

/* ---------------- Exports ---------------- */
export {
  hostFrom, isJupHost, isDexHost, isHeliusHost, isJitoHost,
  groupFromHost, minIntervalFor, maxParallelFor,
};
