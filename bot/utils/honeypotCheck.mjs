// File: bot/utils/honeypotCheck.mjs
// Heuristic SELL-ability probe via Jupiter v6 with robust HTTP + rate-limit handling.
//
// - Uses shared JUP base + headers from jupBase.mjs
// - Handles 451/204 as JUP_DISABLED (clean soft-fail)
// - Returns JUP_COOLING instead of spinning when cooling
// - Applies onlyDirectRoutes/restrictIntermediateTokens; honors SELL_ALLOW_2HOP
// - Canonical DEX labels (Meteora + DLMM, Raydium, Orca, Pump)
// - Avoids Pump-only restriction (Jupiter can’t route Pump pools)
// - Optionally respects per-mint cooldown if exposed by rateLimiters
// - Honors HONEYPOT_ONLY_DEXES, else falls back to SELL_ONLY_DEXES

import './env.mjs';
import { log } from './logger.mjs';
import { jFetch } from './http.mjs';
import {
  withJupQuotaForMint,
  report429,
  jup429Hook,
  mintCooldownRemainingMs,
  jupQuotaStatus,
} from './rateLimiters.mjs';
import { JUP_BASE_URL, JUP_HEADERS } from './jupBase.mjs';

// ---- Canonical DEX name mapper --------------------------------------------
let mapOnlyDexes = (input) => {
  if (!input) return '';
  const parts = (Array.isArray(input) ? input : String(input).split(/[,\s]+/))
    .map(s => s.trim()).filter(Boolean);
  const out = new Set();
  for (const pRaw of parts) {
    const p = String(pRaw).toLowerCase();
    if (p.includes('meteora')) { out.add('Meteora'); out.add('Meteora DLMM'); }
    else if (p.includes('raydium')) out.add('Raydium');
    else if (p.includes('orca')) out.add('Orca');
    else if (p.includes('pump')) out.add('Pump');
    else if (pRaw) out.add(pRaw);
  }
  return Array.from(out).join(',');
};

try {
  const jc = await import('./jupClient.mjs');
  if (typeof jc?.mapOnlyDexes === 'function') mapOnlyDexes = jc.mapOnlyDexes;
} catch { /* fallback defined above */ }

// --- Config & constants -----------------------------------------------------
const JUP_BASE = String(JUP_BASE_URL || process.env.JUP_V6_BASE_URL || 'https://quote-api.jup.ag').replace(/\/+$/,'');
const JUP_MAX_ACCOUNTS = Number(process.env.JUP_MAX_ACCOUNTS ?? 64);
const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const NO_JUPITER = String(process.env.NO_JUPITER ?? 'false') === 'true';
const HONEYPOT_TIMEOUT_MS = Number(process.env.HONEYPOT_TIMEOUT_MS ?? 7000);
const HONEYPOT_RETRIES = Number(process.env.HONEYPOT_RETRIES ?? 1);
const SLIPPAGE_BPS_DEF = Number(process.env.HONEYPOT_SLIPPAGE_BPS ?? 2000);

// Preferred venue restriction
const RAW_ONLY_DEXES =
  process.env.HONEYPOT_ONLY_DEXES?.trim() ||
  process.env.SELL_ONLY_DEXES?.trim() ||
  '';
const HONEYPOT_ONLY_DEXES = mapOnlyDexes(RAW_ONLY_DEXES);
const SELL_ALLOW_2HOP = String(process.env.SELL_ALLOW_2HOP ?? 'true') === 'true';

// Pump restriction helper
function isPumpOnly(onlyDexes) {
  if (!onlyDexes) return false;
  const parts = String(onlyDexes).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return parts.length > 0 && parts.every(p => p === 'pump' || p === 'pump ');
}

// Probe sizes (base units of the *token*)
const PROBE_STEPS = String(process.env.HONEYPOT_PROBE_AMOUNTS || '1000000,10000000,100000000')
  .split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n > 0);

// --- helpers ----------------------------------------------------------------
function reasonFromBody(txt = '') {
  const t = String(txt).toLowerCase();
  if (t.includes('not tradable')) return 'NOT_TRADABLE';
  if (t.includes('no route') || t.includes('no_routes_found') || t.includes('route not found')) return 'NO_ROUTE';
  if (t.includes('liquidity')) return 'NO_LIQUIDITY';
  if (t.includes('too many requests') || t.includes('"statuscode":429')) return 'RATE_LIMIT';
  return 'UNKNOWN';
}

function pickFirstRoute(json) {
  if (!json) return null;
  if (Array.isArray(json.data)) {
    const r = json.data[0];
    const outAmt = Number(r?.outAmount ?? 0);
    return outAmt > 0 ? r : (Array.isArray(r?.routePlan) && r.routePlan.length ? r : null);
  }
  if (json.inputMint && (Number(json.outAmount ?? 0) > 0 || (Array.isArray(json.routePlan) && json.routePlan.length > 0))) {
    return json;
  }
  return null;
}

function buildQuoteUrl({ inMint, outMint, amount, slippageBps, onlyDexes }) {
  const qs = new URLSearchParams({
    inputMint: inMint,
    outputMint: outMint,
    amount: String(amount),
    swapMode: 'ExactIn',
    slippageBps: String(slippageBps),
    asLegacyTransaction: 'false',
    onlyDirectRoutes: SELL_ALLOW_2HOP ? 'false' : 'true',
    restrictIntermediateTokens: 'true',
    maxAccounts: String(JUP_MAX_ACCOUNTS),
  });
  if (onlyDexes) qs.append('onlyDexes', onlyDexes);
  return `${JUP_BASE}/swap/v1/quote?${qs.toString()}`;
}

// --- main API ---------------------------------------------------------------
export async function isLikelySellable(tokenMint, { slippageBps = SLIPPAGE_BPS_DEF } = {}) {
  try {
    if (!tokenMint) return { sellable: false, reason: 'BAD_MINT' };
    if (tokenMint === WSOL || tokenMint === USDC) return { sellable: true, reason: 'BASE_ASSET' };
    if (NO_JUPITER) return { sellable: false, reason: 'JUP_DISABLED' };

    // Modern replacement for isJupCooling
    const lane = jupQuotaStatus();
    if (lane?.coolingMs > 0) return { sellable: false, reason: 'JUP_COOLING' };

    const cooldown = typeof mintCooldownRemainingMs === 'function' ? (mintCooldownRemainingMs(tokenMint) || 0) : 0;
    if (cooldown > 0) return { sellable: false, reason: 'COOLDOWN_ACTIVE' };

    for (const amount of PROBE_STEPS) {
      const attempts = [];
      if (HONEYPOT_ONLY_DEXES && !isPumpOnly(HONEYPOT_ONLY_DEXES)) attempts.push(HONEYPOT_ONLY_DEXES);
      attempts.push('');

      for (const onlyDexes of attempts.filter((v, i, a) => a.indexOf(v) === i)) {
        if (tokenMint === WSOL) {
          log(`[honeypot][DEFENSIVE] inputMint === outputMint (${tokenMint}); skipping self-quote probe`, 'HONEYPOT');
          continue;
        }

        const url = buildQuoteUrl({ inMint: tokenMint, outMint: WSOL, amount, slippageBps, onlyDexes });
        const res = await withJupQuotaForMint(tokenMint, () =>
          jFetch(url, { headers: JUP_HEADERS, timeout: HONEYPOT_TIMEOUT_MS, retries: HONEYPOT_RETRIES, on429: jup429Hook })
        );
        const txt = await res.text().catch(() => '');

        if (!res.ok) {
          if (res.status === 451 || res.status === 204) return { sellable: false, reason: 'JUP_DISABLED' };
          if (res.status === 429) report429(15000);
          const why = reasonFromBody(txt);
          log(`[honeypot] ❌ SELL probe HTTP ${res.status} (amt=${amount}${onlyDexes ? `; onlyDexes=${onlyDexes}` : ''}): ${txt.slice(0,200)}`, 'HONEYPOT');
          if (['NO_ROUTE', 'NOT_TRADABLE', 'NO_LIQUIDITY'].includes(why)) continue;
          return { sellable: false, reason: why === 'UNKNOWN' ? `HTTP_${res.status}` : why };
        }

        const route = pickFirstRoute(JSON.parse(txt || '{}'));
        if (!route) {
          log(`[honeypot] ⚠️ No SELL route for ${tokenMint} at amount=${amount}${onlyDexes ? ` (onlyDexes=${onlyDexes})` : ''}`, 'HONEYPOT');
          continue;
        }
        if (route.notTradable) continue;
        if (route.notEnoughLiquidity) continue;

        log(`[honeypot] ✅ SELL route found (amt=${amount}${onlyDexes ? `; onlyDexes=${onlyDexes}` : ''})`, 'HONEYPOT');
        return { sellable: true, reason: 'OK', via: onlyDexes ? 'restricted' : 'any', usedAmount: amount };
      }
    }
    return { sellable: false, reason: 'NO_ROUTE' };
  } catch (e) {
    log(`[honeypot] ❌ Error probing sellability for ${tokenMint}: ${e?.message || e}`, 'HONEYPOT');
    return { sellable: false, reason: 'ERROR' };
  }
}

export default { isLikelySellable };
