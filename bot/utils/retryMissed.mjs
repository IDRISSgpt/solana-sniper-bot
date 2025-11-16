// File: bot/utils/missedRetry.mjs
//
// Purpose: Re-(typeof attempt!=='undefined' ? attempt : 1) buys for tokens recorded in data/missed.json (or MISSED_* path).
// - Safe file I/O (handles JSON array or .ndjson; preserves extra fields)
// - Strict mint normalization (shared helper) + de-dupe
// - LP precheck via Dexscreener WSOL-side liquidity
// - Optional route probe via Jupiter (mint-aware quota)
// - Per-mint (typeof attempt!=='undefined' ? attempt : 1) cap + cooldown between checks
// - HTML-safe Telegram notifications
// - Cooperates with autoBuyREST (which already has backoffs/quotas)
// - Optional legacy autosell trigger (if imported)
//
// PATCHES:
// - Respect JUP_BASE_URL (fallback https://quote-api.jup.ag)
// - Add canonical SELL_ONLY_DEXES → Jupiter `onlyDexes` for consistent routing with sell path
// - Standardize Jupiter headers (Origin/UA/Accept + optional x-api-key)
// - Use jup429Hook + report429Host for better 429/backoff behavior
// - Minor hardening on I/O and normalization
//
// ENV (all optional):
//   MISSED_RETRY_PATH=./data/missed.json   (takes precedence if set)
//   MISSED_PATH=./data/missed.json         (fallback)
//   MISSED_RETRY_INTERVAL_MS=30000
//   MISSED_LP_THRESHOLD_SOL=0.2
//   MISSED_MAX_ATTEMPTS=10
//   MISSED_RETRY_COOLDOWN_MS=180000
//   SAFETY_THRESHOLD=0
//   HTTP_TIMEOUT_MS=8000
//   HTTP_RETRIES=1
//   MISSED_TTL_MS=0                        (if >0, prune entries older than this many ms on load)
//   JUP_BASE_URL=https://quote-api.jup.ag
//   JUP_API_KEY=...                        (optional, for higher limits)
//   SELL_ONLY_DEXES=meteora,raydium,orca,pump
//   MISSED_RETRY_NOTIFY=true|false

import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
dotenv.config();

import { buildJupHeaders } from './env.mjs';
import { log } from './logger.mjs';
import { jFetch, jFetchJson } from './http.mjs';
import { autoBuyToken } from './autoBuyREST.mjs';
import { checkTokenSafety } from './safetyCheck.mjs';
import { getTokenInfo } from './tokenInfo.mjs';
import { withJupQuotaForMint, report429, report429Host, jup429Hook } from './rateLimiters.mjs';
import { normalizeMint as _normalizeMint } from '../../tools/positionsStore.mjs';
import { PublicKey } from '@solana/web3.js';

// Optional; keep graceful if not present
let maybeTriggerAutoSell = undefined;
try {
  ({ maybeTriggerAutoSell } = await import('./autoSellREST.mjs'));
} catch { /* optional */ }

/* -------------------------- HTML-safe Telegram --------------------------- */
function escapeHtml(s = '') { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function bold(s){ return `<b>${escapeHtml(s)}</b>`; }
function code(s){ return `<code>${escapeHtml(s)}</code>`; }
function link(url,label='solscan'){ const safe=String(url).replace(/"/g,'%22'); return `<a href="${safe}">${escapeHtml(label)}</a>`; }
function notify(html){
  try {
    if (String(process.env.MISSED_RETRY_NOTIFY ?? 'true') === 'true') {
      globalThis.sendTelegramMessage?.(html,{ parse_mode:'HTML' });
    }
  } catch {}
}

/* ------------------------------- Config ---------------------------------- */
const PATH_ENV = (process.env.MISSED_RETRY_PATH && process.env.MISSED_RETRY_PATH.trim())
  || (process.env.MISSED_PATH && process.env.MISSED_PATH.trim())
  || './data/missed.json';

const MISSED_PATH = path.resolve(PATH_ENV);
const EXT = path.extname(MISSED_PATH).toLowerCase();

const RETRY_INTERVAL_MS    = Math.max(5_000, Number(process.env.MISSED_RETRY_INTERVAL_MS ?? 30_000));
const LP_RETRY_THRESHOLD   = Number(process.env.MISSED_LP_THRESHOLD_SOL ?? 0.2);
const MAX_ATTEMPTS         = Math.max(1, Number(process.env.MISSED_MAX_ATTEMPTS ?? 10));
const RETRY_COOLDOWN_MS    = Math.max(10_000, Number(process.env.MISSED_RETRY_COOLDOWN_MS ?? 180_000));
const SAFETY_THRESHOLD     = Number(process.env.SAFETY_THRESHOLD ?? 0);
const HTTP_TIMEOUT_MS      = Number(process.env.HTTP_TIMEOUT_MS ?? 8000);
const HTTP_RETRIES         = Number(process.env.HTTP_RETRIES ?? 1);
const MISSED_TTL_MS        = Number.isFinite(Number(process.env.MISSED_TTL_MS)) ? Number(process.env.MISSED_TTL_MS) : 0;

const DS_URL_BASE = (process.env.DS_URL_ABS || 'https://api.dexscreener.com/latest/dex/pairs/solana').replace(/\/+$/,'');

// Prefer explicit envs; default to quote-api to match /swap/v1/quote semantics
const JUP_BASE_URL_RAW = (process.env.JUP_BASE_URL || process.env.JUP_V6_BASE_URL || 'https://quote-api.jup.ag').replace(/\/+$/,'');
const JUP_BASE_URL = JUP_BASE_URL_RAW;
const JUP_HOST = (() => { try { return new URL(JUP_BASE_URL).host; } catch { return 'quote-api.jup.ag'; } })();

const WSOL = 'So11111111111111111111111111111111111111112';

/* -------- SELL_ONLY_DEXES → Jupiter canonical names (Meteora DLMM etc.) -------- */
const SELL_ONLY_DEXES_RAW = String(process.env.SELL_ONLY_DEXES ?? '').trim();
function mapDexSlugToJupNames(slug) {
  const x = String(slug || '').toLowerCase();
  if (x.includes('pump'))    return 'Pump';
  if (x.includes('meteora')) return 'Meteora,Meteora DLMM';
  if (x.includes('raydium')) return 'Raydium';
  if (x.includes('orca'))    return 'Orca';
  if (x.includes('openbook'))return 'OpenBook';
  if (x.includes('phoenix')) return 'Phoenix';
  return '';
}
function canonicalOnlyDexes(csv) {
  if (!csv) return '';
  const uniq = new Set();
  for (const part of csv.split(/[,\s]+/).map(s => s.trim()).filter(Boolean)) {
    const mapped = mapDexSlugToJupNames(part);
    if (mapped) mapped.split(',').forEach(n => { const t = n.trim(); if (t) uniq.add(t); });
  }
  return Array.from(uniq).join(',');
}
const SELL_ONLY_DEXES = canonicalOnlyDexes(SELL_ONLY_DEXES_RAW);

/* ---------------------------- Local state -------------------------------- */
const retryState = new Map(); // mint -> { attempts, lastChecked }
let tickRunning = false;
let _timer = null;

/* --------------------------- Mint normalization --------------------------- */
function normalizeMintFallback(s) {
  const v = String(s || '').trim();
  if (!v) return null;
  if (v.length < 32 || v.length > 44) return null;
  try { new PublicKey(v); return v; } catch { return null; }
}
function normalizeMintStrict(input) {
  try {
    const m = _normalizeMint(input);
    return m || null;
  } catch {
    return normalizeMintFallback(input);
  }
}

/* --------------------------- File helpers -------------------------------- */
function ensureDirFor(filePath) {
  try { fs.mkdirSync(path.dirname(filePath), { recursive: true }); } catch {}
}

function _normalizeEntry(e) {
  // Accept either string mint or object; keep extra fields if present
  const obj = typeof e === 'string' ? { mint: e } : (e && typeof e === 'object' ? e : null);
  if (!obj || typeof obj.mint !== 'string') return null;
  const mint = normalizeMintStrict(obj.mint);
  if (!mint) return null;
  const lastChecked = Number(obj.lastChecked || 0) || 0;
  return { ...obj, mint, lastChecked };
}

function _readJsonOrNdjson(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // NDJSON fallback: one JSON object per line
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try { out.push(JSON.parse(s)); } catch { /* ignore bad lines */ }
    }
    return out;
  }
}

function pruneByTtl(list) {
  if (!MISSED_TTL_MS || !Array.isArray(list) || !list.length) return list;
  const now = Date.now();
  return list.filter(e => {
    const ts = Date.parse(e?.timestamp || '') || 0;
    return ts > 0 ? (now - ts) <= MISSED_TTL_MS : true; // keep if bad/missing ts
  });
}

function loadList() {
  try {
    if (!fs.existsSync(MISSED_PATH)) return [];
    const raw = (fs.readFileSync(MISSED_PATH, 'utf-8') || '').trim();
    if (!raw) return [];
    let arr = _readJsonOrNdjson(raw)
      .map(_normalizeEntry)
      .filter(Boolean);
    // Optional TTL prune
    const pruned = pruneByTtl(arr);
    if (pruned.length !== arr.length) {
      arr = pruned;
      saveList(arr); // persist pruning
    }
    return arr;
  } catch {
    return [];
  }
}

function _dedupeMerge(list) {
  // de-dupe by mint, keep newest lastChecked & merge extra fields (reason/score/etc.)
  const byMint = new Map();
  for (const e of (Array.isArray(list) ? list : [])) {
    const prev = byMint.get(e.mint);
    if (!prev) { byMint.set(e.mint, { ...e, lastChecked: Number(e.lastChecked || 0) || 0 }); continue; }
    const newer = (Number(e.lastChecked || 0) || 0) >= (Number(prev.lastChecked || 0) || 0) ? e : prev;
    byMint.set(e.mint, { ...prev, ...newer, lastChecked: Number(newer.lastChecked || 0) || 0 });
  }
  return Array.from(byMint.values());
}

function saveList(list) {
  try {
    const clean = _dedupeMerge(list);
    ensureDirFor(MISSED_PATH);
    if (EXT === '.ndjson') {
      const tmp = `${MISSED_PATH}.tmp`;
      const lines = clean.map(o => { try { return JSON.stringify(o); } catch { return ''; } }).filter(Boolean);
      fs.writeFileSync(tmp, lines.join('\n') + (lines.length ? '\n' : ''));
      fs.renameSync(tmp, MISSED_PATH);
    } else {
      const tmp = `${MISSED_PATH}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(clean, null, 2));
      fs.renameSync(tmp, MISSED_PATH);
    }
  } catch (e) {
    log(`[missedRetry] ❌ Failed to write ${MISSED_PATH}: ${e?.message || e}`, 'ERROR');
  }
}

/* ----------------------------- Helpers ----------------------------------- */
async function getLpApproxSol(mint) {
  try {
    const { ok, json } = await jFetchJson(`${DS_URL_BASE}/${mint}`, {
      timeoutMs: HTTP_TIMEOUT_MS,
      retries: HTTP_RETRIES,
      domain: 'DEX',
      tag: 'DEX',
      headers: { accept: 'application/json' },
    });
    if (!ok) return 0;
    const pairs = Array.isArray(json?.pairs) ? json.pairs : [];
    let best = 0;
    for (const p of pairs) {
      const base = p?.baseToken?.address;
      const quote = p?.quoteToken?.address;
      if (base !== mint && quote !== mint) continue;

      if (base === WSOL && p?.liquidity?.base)   best = Math.max(best, Number(p.liquidity.base));
      if (quote === WSOL && p?.liquidity?.quote) best = Math.max(best, Number(p.liquidity.quote));
    }
    return Number.isFinite(best) ? best : 0;
  } catch {
    return 0;
  }
}

async function routeIsReady(mint, probeSol = 0.01) {
  try {
    const lamports = Math.max(1, Math.round(Math.max(0.001, probeSol) * 1e9));
    
    // 🧠 Defensive guard: prevent self-quote (inputMint === outputMint)
    if (mint === WSOL) {
      log(`[missedRetry][DEFENSIVE] inputMint === outputMint (${mint}); skipping self-quote probe`, 'JUPITER');
      return false;
    }

    const qs = new URLSearchParams({
      inputMint: WSOL,
      outputMint: mint,
      amount: String(lamports),
      slippageBps: '2500',
      asLegacyTransaction: 'false',
      onlyDirectRoutes: 'true',
      restrictIntermediateTokens: 'true',
      maxAccounts: '64',
    });
    if (SELL_ONLY_DEXES) qs.append('onlyDexes', SELL_ONLY_DEXES);
    const url = `${JUP_BASE_URL}/swap/v1/quote?${qs.toString()}`;

    const headers = buildJupHeaders();

    const res = await withJupQuotaForMint(mint, () =>
      jFetch(url, {
        headers,
        timeoutMs: Math.max(HTTP_TIMEOUT_MS, 8000),
        retries: Math.max(1, HTTP_RETRIES),
        on429: jup429Hook,
        domain: 'JUPITER',
        tag: 'JUPITER',
      })
    );

    if (!res.ok) {
      if (res.status === 429) {
        report429(res);
        report429Host(JUP_HOST, 15_000);
      } else if (res.status >= 500) {
        report429Host(JUP_HOST, 12_000);
      }
      return false;
    }
    const data = await res.json().catch(() => null);
    const route = Array.isArray(data?.data) ? data.data[0] : data;
    const out = Number(route?.outAmount ?? 0);
    return out > 0 || (Array.isArray(route?.routePlan) && route.routePlan.length > 0);
  } catch (e) {
    const msg = String(e?.message || e);
    if (/429|Too ?Many ?Requests|ECONN|ENOTFOUND|ETIMEDOUT|timeout/i.test(msg)) {
      report429Host(JUP_HOST, 12_000);
    }
    return false;
  }
}

/* -------------------------------- Main ----------------------------------- */
export function startMissedRetry() {
  // Prevent duplicate timers if called twice
  if (globalThis._missedRetryTimer) {
    log('[missedRetry] ℹ️ already running; reusing existing timer.', 'RETRY');
    return globalThis._missedRetryTimer;
  }

  _timer = setInterval(async () => {
    if (tickRunning) return; // prevent overlap if a slow iteration
    tickRunning = true;

    try {
      const list = loadList();
      if (!Array.isArray(list) || list.length === 0) { tickRunning = false; return; }

      const now = Date.now();
      const remaining = [];

      for (const entry of list) {
        const mint = normalizeMintStrict(entry.mint);
        if (!mint) continue;

        const lastChecked = Number(entry.lastChecked || 0);
        const mem = retryState.get(mint) || { attempts: 0, lastChecked: 0 };
        const last = Math.max(lastChecked, mem.lastChecked);

        // backoff per mint using persisted timestamp AND in-memory
        if (now - last < RETRY_COOLDOWN_MS) {
          remaining.push({ ...entry, mint, lastChecked: last });
          continue;
        }
        if (mem.attempts >= MAX_ATTEMPTS) {
          log(`[missedRetry] ⛔ Gave up on ${mint} after ${MAX_ATTEMPTS} attempts.`, 'RETRY');
          // drop it permanently
          continue;
        }

        try {
          log(`[missedRetry] 🔄 Rechecking ${mint}`, 'RETRY');

          // Seed downstream helpers (best-effort)
          try {
            globalThis.enqueueWsProbe?.(mint);
            globalThis.addPoolWatch?.(mint);
          } catch {}

          // Quick safety gate (best-effort)
          let safe = true;
          try {
            const score = await checkTokenSafety(mint);
            safe = Number(score) >= SAFETY_THRESHOLD;
            log(`[missedRetry] 🧠 safety=${score} (threshold ${SAFETY_THRESHOLD})`, 'RETRY');
          } catch { /* if safety fails, try LP/route anyway */ }

          // LP and/or route probe
          const lp = await getLpApproxSol(mint);
          const routeOk = lp >= LP_RETRY_THRESHOLD ? true : await routeIsReady(mint, 0.01);

          log(`[missedRetry] 📈 LP≈${lp.toFixed(4)} SOL | routeOk=${routeOk}`, 'RETRY');

          if (safe && (lp >= LP_RETRY_THRESHOLD || routeOk)) {
            // Meta for nicer ping (best-effort)
            let symbol = '???', name = 'Unknown';
            try {
              const meta = await getTokenInfo(mint);
              symbol = meta?.symbol || symbol;
              name = meta?.name || name;
            } catch {}

            notify(
              `🔁 ${bold('Retrying missed mint')}<br>` +
              `${bold('Mint')}: ${code(mint)}<br>` +
              `Symbol: ${escapeHtml(symbol)}<br>` +
              `Name: ${escapeHtml(name)}<br>` +
              `LP≈ ${bold(lp.toFixed(4) + ' SOL')}`
            );

            const result = await autoBuyToken(mint, { isRetry: true });

            // Update (typeof attempt!=='undefined' ? attempt : 1) state
            const next = { attempts: mem.attempts + 1, lastChecked: now };
            retryState.set(mint, next);

            if (result?.txid) {
              log(`[missedRetry] ✅ Retry succeeded for ${mint} | TX: ${result.txid}`, 'BUY');
              notify(
                `✅ ${bold('Buy success (retry)')}<br>` +
                `${bold('Mint')}: ${code(mint)}<br>` +
                `TX: ${link(`https://solscan.io/tx/${result.txid}`)}`
              );

              // Optional legacy autosell handoff (if present)
              try {
                if (typeof maybeTriggerAutoSell === 'function') {
                  const buyAmt = Number(result.buyAmount || 0);
                  if (buyAmt > 0) maybeTriggerAutoSell(mint, buyAmt);
                }
              } catch {}

              // drop from list (do not push to remaining)
            } else {
              log(`[missedRetry] ❌ Retry failed for ${mint} — keeping for later.`, 'RETRY');
              remaining.push({ ...entry, mint, lastChecked: now });
            }
          } else {
            // not safe or not ready — schedule later
            remaining.push({ ...entry, mint, lastChecked: now });
          }
        } catch (e) {
          log(`[missedRetry] ❌ Error retrying ${mint}: ${e?.message || e}`, 'ERROR');
          // count (typeof attempt!=='undefined' ? attempt : 1) even on error to avoid infinite loops on bad inputs
          retryState.set(mint, { attempts: (mem.attempts + 1), lastChecked: now });
          remaining.push({ ...entry, mint, lastChecked: now });
        }
      }

      saveList(remaining);
    } catch (e) {
      log(`[missedRetry] ❌ Tick error: ${e?.message || e}`, 'ERROR');
    } finally {
      tickRunning = false;
    }
  }, RETRY_INTERVAL_MS);

  try { _timer.unref?.(); } catch {}
  globalThis._missedRetryTimer = _timer;
  log(`[missedRetry] ✅ started — interval ${RETRY_INTERVAL_MS} ms, LP threshold ${LP_RETRY_THRESHOLD} SOL`, 'RETRY');
  return _timer;
}

export function stopMissedRetry() {
  try { if (_timer) clearInterval(_timer); } catch {}
  _timer = null;
  tickRunning = false;
  globalThis._missedRetryTimer = null;
}

export default { startMissedRetry, stopMissedRetry };
