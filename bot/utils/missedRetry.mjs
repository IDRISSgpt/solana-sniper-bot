// File: bot/utils/missedRetry.mjs
// Purpose: Periodically retry previously "missed" buys once LP or Jupiter route shows up.
// (Full safe version 2025-11-04 with Jupiter route-ready detection)

import dotenv from 'dotenv';
dotenv.config();

import { log } from './logger.mjs';
import { jFetch } from './http.mjs';
import { autoBuyToken } from './autoBuyREST.mjs';
import { isMintCooling, mintCooldownRemainingMs } from './rateLimiters.mjs';
import { getMissed, removeMissed } from './attemptsTracker.mjs';

/* ------------------------ HTML-safe helpers ------------------------------- */
function escapeHtml(s = '') { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function bold(s) { return `<b>${escapeHtml(s)}</b>`; }
function code(s) { return `<code>${escapeHtml(s)}</code>`; }
function link(url, label = 'solscan') { const safe = String(url).replace(/"/g, '%22'); return `<a href="${safe}">${escapeHtml(label)}</a>`; }
function notify(html) {
  try {
    if (String(process.env.MISSED_RETRY_NOTIFY ?? 'true') === 'true') {
      globalThis.sendTelegramMessage?.(html, { parse_mode: 'HTML' });
    }
  } catch {}
}

/* ------------------------------ Tunables ---------------------------------- */
const ENABLED = String(process.env.MISSED_RETRY_ENABLED ?? 'true') === 'true';
const INTERVAL_MS = Math.max(5_000, Number(process.env.MISSED_RETRY_INTERVAL_MS ?? 30_000));
const MIN_LP_SOL = (() => {
  if (Number.isFinite(Number(process.env.MISSED_RETRY_MIN_LP_SOL))) return Number(process.env.MISSED_RETRY_MIN_LP_SOL);
  if (Number.isFinite(Number(process.env.POOL_MIN_LP_SOL))) return Number(process.env.POOL_MIN_LP_SOL);
  return 0.2;
})();
const RETRY_COOLDOWN_MS = Math.max(30_000, Number(process.env.MISSED_RETRY_COOLDOWN_MS ?? 180_000));
const MAX_ATTEMPTS = Math.max(1, Number(process.env.MISSED_RETRY_MAX_ATTEMPTS ?? 10));
const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS ?? 8000);
const HTTP_RETRIES = Number(process.env.HTTP_RETRIES ?? 0);
const DS_URL = (process.env.DS_URL_ABS || 'https://api.dexscreener.com/latest/dex/pairs/solana').replace(/\/+$/, '');
const JUP_BASE = 'https://api.jup.ag/swap/v1/quote';
const WSOL = 'So11111111111111111111111111111111111111112';

/* ------------------------------ State ------------------------------------- */
const retryState = new Map();
const LP_TTL_MS = Math.max(30_000, Number(process.env.MISSED_LP_TTL_MS ?? 180_000));
const LP_ZERO_TTL_MS = Math.max(10_000, Math.min(LP_TTL_MS, 45_000));
const _lpCache = new Map();

/* ------------------------- Dexscreener snapshot --------------------------- */
async function getLpApproxSol(mint) {
  const hit = _lpCache.get(mint);
  if (hit && Date.now() - hit.t < (hit.v > 0 ? LP_TTL_MS : LP_ZERO_TTL_MS)) return hit.v;
  try {
    const res = await jFetch(`${DS_URL}/${mint}`, {
      timeoutMs: HTTP_TIMEOUT_MS,
      retries: HTTP_RETRIES,
      domain: 'DEX',
      tag: 'DEX',
      headers: { accept: 'application/json' },
    });
    if (!res.ok) { _lpCache.set(mint, { v: 0, t: Date.now() }); return 0; }
    const json = await res.json();
    const pairs = Array.isArray(json?.pairs) ? json.pairs : [];
    let best = 0;
    for (const p of pairs) {
      const base = p?.baseToken?.address;
      const quote = p?.quoteToken?.address;
      if (base !== mint && quote !== mint) continue;
      if (base === WSOL && p?.liquidity?.base) best = Math.max(best, Number(p.liquidity.base));
      if (quote === WSOL && p?.liquidity?.quote) best = Math.max(best, Number(p.liquidity.quote));
    }
    const v = Number.isFinite(best) ? best : 0;
    _lpCache.set(mint, { v, t: Date.now() });
    return v;
  } catch {
    _lpCache.set(mint, { v: 0, t: Date.now() });
    return 0;
  }
}

/* --------------------- Jupiter route-ready detector ----------------------- */
async function isJupRouteReady(mint) {
  try {
    const key = process.env.JUP_API_KEY || '';
    const url = `${JUP_BASE}?inputMint=${WSOL}&outputMint=${mint}&amount=1000000`;
    const res = await fetch(url, { headers: key ? { 'x-api-key': key } : {} });
    if (!res.ok) return false;
    const js = await res.json().catch(() => ({}));
    return typeof js?.outAmount !== 'undefined' && js.errorCode !== 'COULD_NOT_FIND_ANY_ROUTE';
  } catch { return false; }
}

/* ------------------------------ Main loop --------------------------------- */
let _looping = false;
let _started = false;
let _timer = null;

export function startMissedRetry() {
  if (!ENABLED) {
    log('[missedRetry] ⛔ Disabled by MISSED_RETRY_ENABLED=false', 'RETRY');
    return;
  }
  if (_started) return;
  _started = true;

  _timer = setInterval(async () => {
    if (_looping) return;
    _looping = true;
    try {
      let missed = [];
      try { missed = await getMissed(); }
      catch (e) { log(`[missedRetry] ❌ getMissed() failed: ${e?.message || e}`, 'ERROR'); return; }
      if (!Array.isArray(missed) || missed.length === 0) return;

      const now = Date.now();
      for (const row of missed) {
        const mint = typeof row === 'string' ? row : String(row?.mint || '');
        if (!mint) continue;
        try {
          if (isMintCooling?.(mint)) {
            const rem = mintCooldownRemainingMs?.(mint) || 0;
            log(`[missedRetry] ⏸️ Backoff active for ${mint} ~${(rem/1000).toFixed(1)}s`, 'RETRY');
            continue;
          }
        } catch {}

        const state = retryState.get(mint) || { count: 0, lastChecked: 0 };
        if (now - state.lastChecked < RETRY_COOLDOWN_MS) continue;
        if (state.count >= MAX_ATTEMPTS) {
          log(`[missedRetry] ❌ Gave up on ${mint} after ${MAX_ATTEMPTS} attempts.`, 'ERROR');
          try { await removeMissed(mint); } catch {}
          retryState.delete(mint);
          continue;
        }

        try {
          const lp = await getLpApproxSol(mint);
          const routeReady = await isJupRouteReady(mint);
          log(`[missedRetry] 🔍 ${mint} | LP=${lp.toFixed(4)} SOL | routeReady=${routeReady}`, 'RETRY');

          if (lp >= MIN_LP_SOL || routeReady) {
            log(`[missedRetry] 🌀 Retrying ${mint} (LP ${lp.toFixed(4)} SOL, routeReady=${routeReady})`, 'RETRY');
            try { globalThis.enqueueWsProbe?.(mint); } catch {}
            const result = await autoBuyToken(mint, { isRetry: true });
            state.count += 1; state.lastChecked = now; retryState.set(mint, state);

            if (result?.txid) {
              log(`[missedRetry] ✅ Retry succeeded for ${mint} | TX: https://solscan.io/tx/${result.txid}`, 'BUY');
              notify(`✅ ${bold('Retry Buy Confirmed')}<br>${bold('Mint')}: ${code(mint)}<br>Via: ${bold(result.via || 'unknown')}<br>TX: ${link(`https://solscan.io/tx/${result.txid}`)}`);
              try { await removeMissed(mint); } catch {}
              retryState.delete(mint);
            } else {
              log(`[missedRetry] ❌ Retry failed for ${mint}`, 'RETRY');
              notify(`⚠️ ${bold('Retry Failed')}<br>${bold('Mint')}: ${code(mint)}`);
            }
          } else {
            log(`[missedRetry] ⏳ Still no LP/route for ${mint}`, 'RETRY');
            state.lastChecked = now; retryState.set(mint, state);
          }
        } catch (e) {
          log(`[missedRetry] ❌ Error retrying ${mint}: ${e?.message || e}`, 'ERROR');
          state.count += 1; state.lastChecked = now; retryState.set(mint, state);
        }
      }
    } finally { _looping = false; }
  }, INTERVAL_MS);

  try { _timer.unref?.(); } catch {}
  log(`[missedRetry] ✅ Loop started (interval ${INTERVAL_MS} ms)`, 'RETRY');
}

export function stopMissedRetry() {
  try { if (_timer) clearInterval(_timer); } catch {}
  _timer = null; _started = false; _looping = false;
  log('[missedRetry] 🛑 Loop stopped', 'RETRY');
}

/* ------------------------------ Auto-boot guard --------------------------- */
const AUTO_BOOT = String(process.env.MISSED_RETRY_AUTO_BOOT ?? 'false') === 'true';
if (AUTO_BOOT) {
  try { startMissedRetry(); } catch (e) { console.error('[missedRetry:init] failed to auto-start:', e); }
} else { log('[missedRetry:init] loaded OK (auto-boot off)', 'RETRY'); }

export default { startMissedRetry, stopMissedRetry };
