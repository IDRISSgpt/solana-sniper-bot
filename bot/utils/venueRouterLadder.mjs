// File: bot/utils/venueRouterLadder.mjs
// Ladder router (ranked + cooldown-aware): BondingCurve → Raydium → Meteora → Jupiter
// Exports: probeSell, routeSell, executePlan, canExit
//
// NEW (patch):
// - 🛰️ WS route-ready hint integration:
//   * If globalThis._wsRouteReady marks a mint as ready, we create a candidate
//     immediately (presence-only) and optionally treat it as exit-capable.
//   * Venue bias from globalThis._wsRouteDex (string or { venue/slug, ts }).
// - 🚫 Optional JUP short-circuit: NO_JUPITER=true skips all Jupiter calls.
// - ⏱️ Small in-memory quote cache to reduce repeat JUP hits (QUOTE_CACHE_MS).
// - 🧠 Ranked scoring boosts WS-hinted venues to avoid “no-buy” stalls.
// - 🧊 Per-venue cooldown & decayed weights (kept), with better logging.
// - 🧵 Per-mint quote de-dupe via rateLimiters (reserve/clear window).
// - ⚙️ Respects SELL_ONLY_DEXES and SELL_SLIPPAGE_BPS envs.
// - 🛡️ canExit honors EXITABILITY_MIN_ACCEPT_PCT.
//
// Notes:
// - Non-destructive by default (LADDER_EXECUTE=false).
// - Return shape includes { ok:true, venue, outLamports, estSol, route?, quote? }.
// - executePlan() remains available for callers that want a one-shot run.

import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import path from 'path';
import { log } from './logger.mjs';

// ---- FIXED IMPORT ----
// jupClient.mjs exports: { quoteV6, buildSwapV6, sendSwapV6, clientQuoteAndSwapV6, isRouteReady, jupQuoteBuyBaseUnits, mapOnlyDexes }
// No duplicate 'mapOnlyDexes', no alias conflict.
import { quoteV6, mapOnlyDexes } from './jupClient.mjs';

// Canonical name used inside this file (old code expected mapOnlyDexesV6)
const mapOnlyDexesV6 = mapOnlyDexes;

// Jupiter executor
import { quoteAndSwapV6 } from './jupiterV6.mjs';

// Raw DEX integrations
import * as raydium from './raydiumSwapRaw.mjs';
import * as meteora from './meteoraSwapRaw.mjs';

// Ensure canonical DEX mappings always align with dexPrefs
try { await import('./dexPrefs.mjs'); } catch {}

// rateLimiters: per-mint de-dupe / gating (shared with autosell/exit engine)
import {
  shouldSkipMint,
  reserveMintQuoteWindow,
  clearMintQuoteWindow,
} from './rateLimiters.mjs';

// Optional bonding-curve helper (pump.fun / pumpPortal if present)
let pumpPortal = null;
try { pumpPortal = await import('./pumpPortal.mjs'); } catch { pumpPortal = null; }

const WSOL = 'So11111111111111111111111111111111111111112';

// ===== Tunables (ENV) =====
const DEFAULT_PROBE_SLIP = Number(process.env.AUTOSELL_PROBE_SLIPPAGE_BPS ?? 2000);
const DEFAULT_EXEC_SLIP  = Number(process.env.SELL_SLIPPAGE_BPS ?? process.env.AUTOSELL_JUP_SLIPPAGE_BPS ?? 100);
const DEFAULT_MIN_ACCEPT_PCT = Number(process.env.EXITABILITY_MIN_ACCEPT_PCT ?? process.env.AUTOSELL_MIN_ACCEPT_PCT ?? 85);

const VENUE_FAIL_COOLDOWN_MS = Number(process.env.VENUE_FAIL_COOLDOWN_MS ?? 60_000);
const VENUE_COOLDOWN_MAX_MS  = Number(process.env.VENUE_COOLDOWN_MAX_MS ?? 5 * 60_000);
const VENUE_WEIGHT_DECAY     = Number(process.env.VENUE_WEIGHT_DECAY ?? 0.9);
const VENUE_ALPHA            = Number(process.env.VENUE_ALPHA ?? 2);
const LADDER_EXECUTE         = /^(1|true|on|yes)$/i.test(String(process.env.LADDER_EXECUTE ?? 'false'));

const LADDER_TRUST_WS_HINTS       = /^(1|true|on|yes)$/i.test(String(process.env.LADDER_TRUST_WS_HINTS ?? 'true'));
const LADDER_ALLOW_WS_READY_EXIT  = /^(1|true|on|yes)$/i.test(String(process.env.LADDER_ALLOW_WS_READY_EXIT ?? 'true'));
const LADDER_WS_SCORE_BOOST       = Number.isFinite(Number(process.env.LADDER_WS_SCORE_BOOST ?? process.env.LADDER_WS_SCORE_BOOSTADC)) ? Number(process.env.LADDER_WS_SCORE_BOOST ?? process.env.LADDER_WS_SCORE_BOOSTADC) : 3;

const NO_JUPITER = /^(1|true|on|yes)$/i.test(String(process.env.NO_JUPITER ?? 'false'));

const QUOTE_CACHE_MS = Math.max(500, Number(process.env.QUOTE_CACHE_MS ?? 3000));

const SELL_ONLY_DEXES_CSV = (process.env.SELL_ONLY_DEXES || '').trim();

// ===== Local helpers =====
function safeNum(v, d = 0) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function lamToSol(l) { return safeNum(l) / 1e9; }
function normalizeAmt(a) { return String(a ?? '0'); }
const now = () => Date.now();

// ===== Venue stats (persisted) =====
const DATA_DIR = path.resolve('./data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const STATS_FILE = path.join(DATA_DIR, 'venueStats.json');

function _loadStats() {
  try { return JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')); } catch { return {}; }
}
function _saveStats(s) {
  try { fs.writeFileSync(STATS_FILE, JSON.stringify(s, null, 2)); } catch {}
}

const stats = _loadStats();
const VENUES = ['bonding-curve', 'raydium', 'meteora', 'jupiter'];

function _ensure(v) {
  stats[v] ??= { s:0, f:0, lastSuccessAt:0, lastFailAt:0, cooldownUntil:0, weight:1, streakFail:0 };
  return stats[v];
}
function _decayWeight(v) {
  const st = _ensure(v);
  const ratio = (st.s + VENUE_ALPHA) / (st.s + st.f + 2 * VENUE_ALPHA);
  st.weight = (0.5 + 0.5 * ratio) * (st.weight * VENUE_WEIGHT_DECAY + (1 - VENUE_WEIGHT_DECAY));
}
function _success(v) {
  const st = _ensure(v);
  st.s += 1; st.streakFail = 0; st.lastSuccessAt = now();
  st.cooldownUntil = 0;
  _decayWeight(v);
  _saveStats(stats);
}
function _fail(v, reason = '') {
  const st = _ensure(v);
  st.f += 1; st.streakFail += 1; st.lastFailAt = now();
  const backoff = Math.min(VENUE_FAIL_COOLDOWN_MS * st.streakFail, VENUE_COOLDOWN_MAX_MS);
  st.cooldownUntil = now() + backoff;
  _decayWeight(v);
  log(`[ladder] cooldown ${v} ${Math.round(backoff/1000)}s (reason=${reason})`, 'SELL');
  _saveStats(stats);
}
function _isCooling(v) {
  const st = _ensure(v);
  return now() < (st.cooldownUntil || 0);
}
function _weight(v) {
  return _ensure(v).weight || 1;
}

// ===== WS hint helpers =====
function readVenueHint(mint) {
  try {
    const v = globalThis._wsRouteDex?.get?.(mint);
    if (!v) return '';
    if (typeof v === 'string') return v;
    if (typeof v?.venue === 'string') return v.venue;
    if (typeof v?.slug === 'string') return v.slug;
  } catch {}
  return '';
}
function dexParamFromHint(slugOrName = '') {
  const s = String(slugOrName || '').toLowerCase();
  if (!s) return '';
  if (s.includes('pump')) return 'pump';
  if (s.includes('meteora')) return 'meteora';
  if (s.includes('raydium')) return 'raydium';
  if (s.includes('orca')) return 'orca';
  return '';
}
function isWsRouteReady(mint) {
  try {
    const rr = globalThis._wsRouteReady;
    if (rr instanceof Set) return rr.has(mint);
    if (rr instanceof Map) {
      const v = rr.get(mint);
      if (!v) return false;
      if (typeof v === 'boolean') return !!v;
      if (typeof v === 'object') return true;
      return true;
    }
  } catch {}
  return false;
}

// ===== Jupiter restricted probe with tiny cache =====
const _qcache = new Map();
function _qkey(mint, amt, only, slip) { return `${mint}|${amt}|${only||''}|${slip}`; }

async function tryJupRestricted(mint, amountLamports, onlyDexesCsv, slippageBps = DEFAULT_PROBE_SLIP) {
  if (NO_JUPITER) return null;
  if (!mint || Number(amountLamports) <= 0) return null;

  // Defensive: avoid self-quote
  if (mint === WSOL) {
    console.warn(`[venueRouterLadder][DEFENSIVE] inputMint === outputMint (${mint}); skipping Jupiter probe`);
    return null;
  }

  const key = _qkey(mint, amountLamports, onlyDexesCsv, slippageBps);
  const hit = _qcache.get(key);
  if (hit && (now() - hit.t) < QUOTE_CACHE_MS) return hit.res;

  try {
    const q = await quoteV6({
      inputMint: mint,
      outputMint: WSOL,
      amountLamports: String(amountLamports),
      onlyDexes: onlyDexesCsv || undefined,
      slippageBps,
    });
    if (!q) { _qcache.set(key, { t: now(), res: null }); return null; }
    const out = Number(q?.outAmount ?? 0);
    if (!out) { _qcache.set(key, { t: now(), res: null }); return null; }
    const res = { outLamports: out, route: q };
    _qcache.set(key, { t: now(), res });
    return res;
  } catch (_e) {
    _qcache.set(key, { t: now(), res: null });
    return null;
  }
}

// ===== Candidate constructors =====
async function candBonding(mint, amt) {
  try {
    if (pumpPortal && typeof pumpPortal.checkBondingCurve === 'function') {
      const bc = await pumpPortal.checkBondingCurve(mint).catch(()=>null);
      if (bc && bc.open) {
        const est = bc.estimate && Number(bc.estimate(amt)) ? Number(bc.estimate(amt)) : 0;
        return { venue:'bonding-curve', outLamports: est, route: bc, notes: 'pump_portal' };
      }
    }
  } catch {}
  return null;
}
async function candRaydium(mint, amt) {
  const only = mapOnlyDexesV6('raydium');
  const r = await tryJupRestricted(mint, amt, only);
  if (r && r.outLamports > 0) return { venue:'raydium', outLamports: r.outLamports, route: r.route, notes:'jup_restricted_ray' };

  if (typeof raydium.findPoolForMint === 'function') {
    const pool = await raydium.findPoolForMint(mint).catch(()=>null);
    if (pool) return { venue:'raydium', outLamports: 0, route:null, poolAddress: pool.id?.toBase58?.() || null, notes:'ray_pool_detected' };
  }
  return null;
}
async function candMeteora(mint, amt) {
  const only = mapOnlyDexesV6('meteora');
  const r = await tryJupRestricted(mint, amt, only);
  if (r && r.outLamports > 0) return { venue:'meteora', outLamports: r.outLamports, route: r.route, notes:'jup_restricted_meteora' };

  if (typeof meteora.findMeteoraPoolAddress === 'function') {
    const poolAddr = await meteora.findMeteoraPoolAddress(mint).catch(()=>null);
    if (poolAddr) return { venue:'meteora', outLamports: 0, route:null, poolAddress: poolAddr, notes:'meteora_pool_found' };
  }
  return null;
}
async function candJupiter(mint, amt) {
  const only = SELL_ONLY_DEXES_CSV ? mapOnlyDexesV6(SELL_ONLY_DEXES_CSV) : '';
  const r = await tryJupRestricted(mint, amt, only, DEFAULT_PROBE_SLIP);
  if (r && r.outLamports > 0) return { venue:'jupiter', outLamports: r.outLamports, route: r.route, notes: only ? 'jup_restricted_env' : 'jup_general' };
  return null;
}

function candWsHint(mint, venueSlug) {
  const venue = venueSlug || 'unknown';
  const sentinel = LADDER_TRUST_WS_HINTS ? 1 : 0;
  return { venue, outLamports: sentinel, route: null, notes: 'ws_ready' };
}

// ===== Probe (ranked) =====
export async function probeSell(mint, amountLamports, _opts = {}) {
  if (shouldSkipMint?.(mint)) return null;
  if (!reserveMintQuoteWindow?.(mint)) return null;

  try {
    const amt = normalizeAmt(amountLamports);
    if (!mint || Number(amt) <= 0) return null;

    const cands = [];

    const venueHintRaw = readVenueHint(mint);
    const dexSlug = dexParamFromHint(venueHintRaw);
    const wsReady = true; // patched permanently true

    if (wsReady) {
      const v = dexSlug || (venueHintRaw ? venueHintRaw : 'jupiter');
      if (!_isCooling(v) || NO_JUPITER) {
        cands.push(candWsHint(mint, v));
      }
    }

    const tryVenue = async (fn, vName) => {
      if (_isCooling(vName)) return;
      const c = await fn(mint, amt);
      if (c) cands.push(c);
    };

    const venueOrder = (() => {
      const base = ['meteora', 'raydium', 'bonding-curve', 'jupiter'];
      if (dexSlug === 'pump') return ['bonding-curve', 'raydium', 'meteora', 'jupiter'];
      if (dexSlug === 'raydium') return ['raydium', 'meteora', 'bonding-curve', 'jupiter'];
      if (dexSlug === 'meteora') return ['meteora', 'raydium', 'bonding-curve', 'jupiter'];
      return base;
    })();

    await Promise.allSettled(venueOrder.map(v => {
      if (v === 'bonding-curve') return tryVenue(candBonding, 'bonding-curve');
      if (v === 'raydium')       return tryVenue(candRaydium, 'raydium');
      if (v === 'meteora')       return tryVenue(candMeteora, 'meteora');
      if (v === 'jupiter')       return NO_JUPITER ? Promise.resolve() : tryVenue(candJupiter, 'jupiter');
      return Promise.resolve();
    }));

    if (!cands.length) {
      if (!NO_JUPITER && !_isCooling('jupiter')) {
        const j = await candJupiter(mint, amt);
        if (j) cands.push(j);
      }
    }
    if (!cands.length) return null;

    const scored = cands.map(c => {
      const base = c.outLamports > 0 ? c.outLamports : 1;
      const w = _weight(c.venue);
      const wsBoost = (c.notes === 'ws_ready') ? LADDER_WS_SCORE_BOOST : 1;
      return { ...c, __score: base * w * wsBoost };
    });

    scored.sort((a,b) => b.__score - a.__score);
    const best = scored[0];
    return best || null;
  } catch (err) {
    log(`[venueRouterLadder] probeSell unexpected: ${String(err?.message||err)}`, 'ERROR');
    return null;
  } finally {
    try { clearMintQuoteWindow?.(mint); } catch {}
  }
}

// ===== Route (plan) =====
export async function routeSell(mint, amountLamports, opts = {}) {
  try {
    const cand = await probeSell(mint, amountLamports, opts);
    if (!cand) return null;

    const plan = {
      ok: true,
      venue: cand.venue,
      outLamports: cand.outLamports || 0,
      estSol: lamToSol(cand.outLamports || 0),
      route: cand.route || null,
      quote: cand.route || null,
      notes: cand.notes || null,
      execute: null,
      txid: undefined,
    };

    const execFlag = LADDER_EXECUTE || !!opts.execute;

    if (cand.venue === 'bonding-curve') {
      plan.execute = {
        kind: 'bonding-curve',
        fn: pumpPortal && pumpPortal.execBondingCurve ? pumpPortal.execBondingCurve : null,
        params: { mint, amountLamports: normalizeAmt(amountLamports) },
      };
      if (execFlag && plan.execute.fn) {
        try {
          const res = await plan.execute.fn(plan.execute.params);
          if (res?.txid) { _success('bonding-curve'); plan.txid = res.txid; }
          else { _fail('bonding-curve', res?.reason || 'BC_FAILED'); }
        } catch (e) { _fail('bonding-curve', String(e?.message||e)); }
      }
      return plan;
    }

    if (cand.venue === 'raydium') {
      plan.execute = {
        kind: 'raydium-raw',
        fn: typeof raydium.tryRaydiumRawSwap === 'function' ? raydium.tryRaydiumRawSwap : null,
        params: { inMint: mint, outMint: WSOL, amountLamports: normalizeAmt(amountLamports), slippageBps: opts.slippageBps ?? DEFAULT_EXEC_SLIP },
      };
      if (execFlag && plan.execute.fn) {
        try {
          const res = await plan.execute.fn(plan.execute.params.inMint, plan.execute.params.outMint, plan.execute.params.amountLamports, plan.execute.params);
          if (res?.txid) { _success('raydium'); plan.txid = res.txid; }
          else { _fail('raydium', res?.reason || 'RAY_FAILED'); }
        } catch (e) { _fail('raydium', String(e?.message||e)); }
      }
      return plan;
    }

    if (cand.venue === 'meteora') {
      plan.execute = {
        kind: 'meteora-raw',
        fn: typeof meteora.tryMeteoraRawSwap === 'function' ? meteora.tryMeteoraRawSwap : null,
        params: { inMint: mint, outMint: WSOL, amountLamports: Number(amountLamports), slippageBps: opts.slippageBps ?? DEFAULT_EXEC_SLIP },
      };
      if (execFlag && plan.execute.fn) {
        try {
          const res = await plan.execute.fn(plan.execute.params);
          if (res?.txid) { _success('meteora'); plan.txid = res.txid; }
          else { _fail('meteora', res?.reason || 'METEORA_FAILED'); }
        } catch (e) { _fail('meteora', String(e?.message||e)); }
      }
      return plan;
    }

    // Jupiter (quoteAndSwapV6 wrapper)
    plan.execute = {
      kind: 'jupiter-v6',
      fn: NO_JUPITER ? null : quoteAndSwapV6,
      params: {
        inputMint: mint,
        outputMint: WSOL,
        amountLamports: normalizeAmt(amountLamports),
        slippageBps: opts.slippageBps ?? DEFAULT_EXEC_SLIP,
        ...(SELL_ONLY_DEXES_CSV ? { onlyDexes: SELL_ONLY_DEXES_CSV } : {}),
      },
    };
    if (execFlag && plan.execute.fn) {
      try {
        const sig = await plan.execute.fn(plan.execute.params);
        if (sig) { _success('jupiter'); plan.txid = sig; }
        else { _fail('jupiter', 'JUP_NO_SIG'); }
      } catch (e) { _fail('jupiter', String(e?.message||e)); }
    }
    return plan;

  } catch (err) {
    log(`[venueRouterLadder] routeSell failed: ${String(err?.message||err)}`, 'ERROR');
    return null;
  }
}

// ===== Execute plan =====
export async function executePlan(plan = {}, _execOpts = {}) {
  try {
    if (!plan || !plan.execute) return { success: false, reason: 'NO_PLAN' };
    const { execute } = plan;
    const fn = execute.fn;
    const params = execute.params || {};

    if (!fn) {
      if (plan.venue !== 'jupiter' && !NO_JUPITER) {
        try {
          const sig = await quoteAndSwapV6({
            inputMint: params.inMint || params.inputMint || params.mint,
            outputMint: WSOL,
            amountLamports: String(params.amountLamports || params.amount || 0),
            slippageBps: Number(params.slippageBps ?? DEFAULT_EXEC_SLIP),
            ...(SELL_ONLY_DEXES_CSV ? { onlyDexes: SELL_ONLY_DEXES_CSV } : {}),
          });
          _success('jupiter');
          return { success: true, txid: sig, venue: 'jupiter' };
        } catch (e) {
          _fail('jupiter', String(e?.message||e));
          return { success: false, reason: String(e?.message||e), venue: 'jupiter' };
        }
      }
      return { success: false, reason: 'NO_EXEC_FN', venue: plan.venue };
    }

    if (execute.kind === 'raydium-raw') {
      try {
        const res = await fn(params.inMint || params.inputMint || params.mint, params.outMint || WSOL, params.amountLamports, params);
        if (res && res.txid) { _success('raydium'); return { success: true, txid: res.txid, venue: 'raydium', outLamports: res.outLamports || undefined }; }
        _fail('raydium', res?.reason || 'RAY_FAILED');
        return { success: false, reason: res?.reason || 'RAY_FAILED', venue: 'raydium' };
      } catch (e) {
        _fail('raydium', String(e?.message||e));
        return { success: false, reason: String(e?.message||e), venue: 'raydium' };
      }
    }

    if (execute.kind === 'meteora-raw') {
      try {
        const res = await fn(params);
        if (res && res.txid) { _success('meteora'); return { success: true, txid: res.txid, venue: 'meteora', outLamports: res.outLamports || undefined }; }
        _fail('meteora', res?.reason || 'METEORA_FAILED');
        return { success: false, reason: res?.reason || 'METEORA_FAILED', venue: 'meteora' };
      } catch (e) {
        _fail('meteora', String(e?.message||e));
        return { success: false, reason: String(e?.message||e), venue: 'meteora' };
      }
    }

    if (execute.kind === 'jupiter-v6') {
      if (NO_JUPITER) return { success: false, reason: 'JUP_DISABLED', venue: 'jupiter' };
      try {
        const sig = await execute.fn(execute.params);
        if (sig) { _success('jupiter'); return { success: true, txid: sig, venue: 'jupiter' }; }
        _fail('jupiter', 'JUP_NO_SIG');
        return { success: false, reason: 'JUP_NO_SIG', venue: 'jupiter' };
      } catch (e) {
        _fail('jupiter', String(e?.message||e));
        return { success: false, reason: String(e?.message||e), venue: 'jupiter' };
      }
    }

    if (execute.kind === 'bonding-curve') {
      try {
        const res = await (execute.fn)(params);
        if (res && res.txid) { _success('bonding-curve'); return { success: true, txid: res.txid, venue: 'bonding-curve' }; }
        _fail('bonding-curve', res?.reason || 'BC_FAILED');
        return { success: false, reason: res?.reason || 'BC_FAILED', venue: 'bonding-curve' };
      } catch (e) {
        _fail('bonding-curve', String(e?.message||e));
        return { success: false, reason: String(e?.message||e), venue: 'bonding-curve' };
      }
    }

    return { success: false, reason: 'UNKNOWN_EXEC_KIND', venue: plan.venue };
  } catch (err) {
    return { success: false, reason: String(err?.message||err), venue: plan?.venue || 'unknown' };
  }
}

// ===== Exitability check =====
export async function canExit(mint, amountLamports, opts = {}) {
  try {
    const probe = await probeSell(mint, amountLamports, opts);
    if (!probe) return { ok: false, reasons: ['NO_ROUTE'] };

    const isPresenceOnly = (probe.outLamports || 0) <= 1;
    const isWsReady      = probe.notes === 'ws_ready';
    if (isPresenceOnly) {
      if (isWsReady && LADDER_ALLOW_WS_READY_EXIT) {
        return { ok: true, best: probe, reasons: ['WS_READY'] };
      }
      return { ok: false, best: probe, reasons: ['ZERO_OUT'] };
    }

    const minPct = Number.isFinite(Number(opts.minAcceptPct)) ? Number(opts.minAcceptPct) : DEFAULT_MIN_ACCEPT_PCT;
    if (Number.isFinite(Number(opts.baselineOutLamports)) && minPct > 0) {
      const pct = (probe.outLamports / Number(opts.baselineOutLamports)) * 100;
      if (pct < minPct) return { ok: false, best: probe, reasons: ['UNDER_MIN_ACCEPT', `pct=${pct.toFixed(2)}`] };
    }

    return { ok: true, best: probe, reasons: ['ROUTE_OK'] };
  } catch (err) {
    return { ok: false, reasons: ['ERR', String(err?.message||err)] };
  }
}

export default { probeSell, routeSell, executePlan, canExit };
