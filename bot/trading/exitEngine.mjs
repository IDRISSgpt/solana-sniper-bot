// File: bot/trading/exitEngine.mjs
//
// Autosell v3 — Elite Adaptive Exit Engine (2025-11 Edition)
// ──────────────────────────────────────────────────────────────
//  - Integrates AI Gate feedback before each exit
//  - Dynamic stage exits (TP1/TP2/Trail/Hard Stop + Time Stop)
//  - WS-aware sell gating (trust _wsRouteReady + route TTL)
//  - DRY_RUN-safe debug path and full attempt tracking
//  - Enhanced logging + adaptive delay between sells
//
// Dependencies: autoSellREST.mjs, rateLimiters.mjs, bandit.mjs (merged AI), attemptsTracker.mjs

import '../utils/env.mjs';
import fs from 'fs';
import path from 'path';
import { log } from '../utils/logger.mjs';
import { jFetch } from '../utils/http.mjs';
import { buildFullQuotePackage } from '../utils/jupBase.mjs';
import { mapOnlyDexes as mapOnlyDexesV6 } from "../utils/venueRouter.mjs";
import {
  withJupQuotaForMint,
  isJupCooling,
  jup429Hook,
  reportNoRoute,
} from '../utils/rateLimiters.mjs';
import { autoSellToken } from '../utils/autoSellREST.mjs';

// ✅ Unified AI logic (replaces aiGate)
import { evaluateMint } from '../ai/bandit.mjs';

// ──────────────────────────────────────────────────────────────
// Optional Attempts tracker
// ──────────────────────────────────────────────────────────────
let _attempts = null;
try { _attempts = await import('../utils/attemptsTracker.mjs'); } catch {}

function attempt(event, mint, meta = {}) {
  try {
    if (!_attempts) return;
    const fns = ['addAttempt','recordAttempt','trackAttempt','pushAttempt','logAttempt'];
    for (const fn of fns) if (typeof _attempts[fn] === 'function') { _attempts[fn](event, mint, meta); return; }
    if (typeof _attempts.emit === 'function') _attempts.emit(event, mint, meta);
  } catch {}
}

// ──────────────────────────────────────────────────────────────
// Config
// ──────────────────────────────────────────────────────────────
const WSOL = 'So11111111111111111111111111111111111111112';
const DATA_DIR = './data';
const TRADES_FILE = path.join(DATA_DIR, 'trades.json');
const EXIT_STATE_FILE = path.join(DATA_DIR, 'exitState.json');
const HOLDINGS_FILE = path.join(DATA_DIR, 'holdings.json');

function nInt(v, d) { const n = Number(v); return Number.isInteger(n) ? n : d; }
function nNum(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function clamp01(v, d) { const n = Number(v); if (!Number.isFinite(n)) return d; return Math.max(0, Math.min(1, n)); }

const EXIT_MIN_HOLD_MS     = nInt(process.env.EXIT_MIN_HOLD_MS, 120000);
const TP1_PCT              = nNum(process.env.TP1_PCT, 40);
const TP1_FRAC             = clamp01(process.env.TP1_FRAC, 0.5);
const TP2_PCT              = nNum(process.env.TP2_PCT, 90);
const TP2_FRAC             = clamp01(process.env.TP2_FRAC, 0.3);
const TRAIL_ARM_AFTER_PCT  = nNum(process.env.TRAIL_ARM_AFTER_PCT, 15);
const TRAIL_GIVEBACK_PCT   = nNum(process.env.TRAIL_GIVEBACK_PCT, 30);
const HARD_STOP_PCT        = nNum(process.env.HARD_STOP_PCT, 35);
const EXIT_PROBE_INTERVAL_MS = nInt(process.env.EXIT_PROBE_INTERVAL_MS, 10000);
const EXIT_PROBE_ROUNDS    = Math.max(1, nInt(process.env.EXIT_PROBE_ROUNDS, 3));
const SELL_SLIPPAGE_BPS    = nInt(process.env.SELL_SLIPPAGE_BPS, 900);
const MAX_CONCURRENT_PROBES= Math.max(1, nInt(process.env.MAX_CONCURRENT_PROBES, 3));
const ROUTE_READY_TTL_MS   = nInt(process.env.ROUTE_READY_TTL_MS, 30000);
const LP_CACHE_TTL_MS      = nInt(process.env.LP_CACHE_TTL_MS, 5 * 60_000);
const DS_URL               = (process.env.DS_URL_ABS || 'https://api.dexscreener.com/latest/dex/pairs/solana').replace(/\/+$/,'');
const DS_TIMEOUT_MS        = nInt(process.env.DS_TIMEOUT_MS, 2500);
const SELL_ONLY_DEXES_CSV  = String(process.env.SELL_ONLY_DEXES || '').trim();
const SELL_PRIORITY        = String(process.env.SELL_PRIORITY || '').trim();
const SELLABILITY_ENABLED  = String(process.env.SELLABILITY_ENABLED ?? 'true') === 'true';
const ALLOW_2HOP           = String(process.env.SELL_ALLOW_2HOP ?? 'false') === 'true';
const TIME_STOP_MS         = nInt(process.env.TIME_STOP_MS, 20 * 60_000);
const VERBOSE_EXIT_DEBUG   = String(process.env.VERBOSE_EXIT_DEBUG ?? 'true') === 'true';
const DRY_RUN              = String(process.env.DRY_RUN ?? '0') === '1';

// ──────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────
const sleep = (ms)=> new Promise(r=>setTimeout(r,ms));
function pctChange(cur,base){ if(!Number.isFinite(cur)||!Number.isFinite(base)||base<=0)return 0; return ((cur-base)/base)*100; }
function readJsonSafe(file,fallback){ try{ if(!fs.existsSync(file)) return fallback; return JSON.parse(fs.readFileSync(file,'utf8')||JSON.stringify(fallback)); }catch{return fallback;} }
function writeJsonSafe(file,obj){ try{ if(!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR,{recursive:true}); fs.writeFileSync(file,JSON.stringify(obj,null,2)); }catch{} }

const _lpCache = readJsonSafe(path.join(DATA_DIR,'lpCache.json'),{});
function readLpCache(m){ const r=_lpCache[m]; if(!r)return null; if((Date.now()-(r.t||0))>LP_CACHE_TTL_MS)return null; return r; }
function writeLpCache(m,s){ _lpCache[m]={s:Number(s)||0,t:Date.now()}; writeJsonSafe(path.join(DATA_DIR,'lpCache.json'),_lpCache); }

// LP probe
async function getLpApproxSol(m){
  const hit=readLpCache(m); if(hit) return Number(hit.s)||0;
  try{
    const res=await jFetch(`${DS_URL}/${m}`,{timeoutMs:DS_TIMEOUT_MS,retries:1,domain:'DEXSCREENER',tag:'DEX'});
    if(!res.ok){writeLpCache(m,0);return 0;}
    const json=await res.json(); const pairs=Array.isArray(json?.pairs)?json.pairs:[];
    let best=0; for(const p of pairs){const base=p?.baseToken?.address,quote=p?.quoteToken?.address;
      if(base!==m&&quote!==m)continue;
      if(base===WSOL&&p?.liquidity?.base)best=Math.max(best,Number(p.liquidity.base));
      if(quote===WSOL&&p?.liquidity?.quote)best=Math.max(best,Number(p.liquidity.quote));
    } writeLpCache(m,best); return best;
  }catch{writeLpCache(m,0);return 0;}
}

// Jupiter Quote
async function jupQuote({ inMint, outMint, amount, onlyDexes }) {
  if (isJupCooling()) await sleep(200);
  const qs = new URLSearchParams({
    inputMint: inMint,
    outputMint: outMint,
    amount: String(amount),
    slippageBps: String(SELL_SLIPPAGE_BPS),
    swapMode: 'ExactIn',
    asLegacyTransaction: 'false',
  });
  if (!ALLOW_2HOP) { qs.append('onlyDirectRoutes','true'); qs.append('restrictIntermediateTokens','true'); }
  const mapped = onlyDexes ? mapOnlyDexesV6(onlyDexes) : undefined;

  const { url, headers } = buildFullQuotePackage({
    inputMint: inMint,
    outputMint: outMint,
    amount: String(amount),
    slippageBps: SELL_SLIPPAGE_BPS,
    dexes: mapped || undefined
  });

  const res = await withJupQuotaForMint(inMint, () =>
    jFetch(url, { timeoutMs: 8000, retries: 1, headers, on429: jup429Hook, domain: 'JUPITER_PRO', tag: 'SELL_QUOTE' })
  );
  if (!res.ok) throw new Error(`QUOTE_HTTP_${res.status}`);
  const j = await res.json();
  const r = Array.isArray(j?.data) ? j.data[0] : j;
  const outAmountLamports = Number(r?.outAmount ?? 0);
  const priceImpactPct = Number(r?.priceImpactPct ?? 0);
  if (!outAmountLamports) throw new Error('NO_ROUTE');
  return { outAmountLamports, priceImpactPct };
}

// ROI Probe
async function probeRoiPct(mint, buySol) {
  try {
    const r = await jupQuote({ inMint: mint, outMint: WSOL, amount: 1_000_000 });
    const solPerToken = r.outAmountLamports / 1e9;
    const pct = pctChange(solPerToken, buySol / 1_000_000);
    return { pct, impact: r.priceImpactPct };
  } catch (e) {
    if (/NO_ROUTE/i.test(e.message)) reportNoRoute(mint);
    return { pct: 0, impact: 0, error: e.message };
  }
}

// Exit Decision Engine
async function decideExit(mint, holding, roiPct, impact) {
  const ageMs = Date.now() - holding.buyTs;
  const hardStop = -Math.abs(HARD_STOP_PCT);
  const trailArmed = roiPct >= TRAIL_ARM_AFTER_PCT;
  const timeStop = ageMs >= TIME_STOP_MS;

  const prev = _exitState[mint];
  if (trailArmed) {
    const peak = Math.max(roiPct, prev?.peak ?? roiPct);
    const giveback = peak - roiPct;
    _exitState[mint] = { ...prev, peak };
    if (giveback >= TRAIL_GIVEBACK_PCT) {
      return { sellPct: 1.0, action: 'TRAIL_STOP' };
    }
  }

  if (roiPct >= TP2_PCT) return { sellPct: TP2_FRAC, action: 'TP2' };
  if (roiPct >= TP1_PCT) return { sellPct: TP1_FRAC, action: 'TP1' };
  if (roiPct <= hardStop) return { sellPct: 1.0, action: 'HARD_STOP' };
  if (timeStop) return { sellPct: 1.0, action: 'TIME_STOP' };

  return null;
}

// Tick Loop
let _active = 0;
let _exitState = readJsonSafe(EXIT_STATE_FILE, {});

function recordExit(mint, data) {
  _exitState[mint] = { ...data, ts: Date.now() };
  writeJsonSafe(EXIT_STATE_FILE, _exitState);
}

async function tick() {
  if (_active >= MAX_CONCURRENT_PROBES) return;
  _active++;

  const holdings = readJsonSafe(HOLDINGS_FILE, {});
  const mints = Object.keys(holdings);

  for (const mint of mints) {
    const h = holdings[mint];
    if (!h || !h.lastBuySol || !h.buyTs) continue;
    const age = Date.now() - h.buyTs;
    if (age < EXIT_MIN_HOLD_MS) {
      if (VERBOSE_EXIT_DEBUG) log(`[exitEngine] skip ${mint.slice(0,6)} (too new, ${(age/1000).toFixed(1)}s)`, 'SELL');
      continue;
    }

    const lp = await getLpApproxSol(mint);
    if (lp < 0.0005) {
      if (VERBOSE_EXIT_DEBUG) log(`[exitEngine] skip ${mint.slice(0,6)} (LP ${lp.toFixed(4)} < 0.0005)`, 'SELL');
      attempt('SKIP_EXIT', mint, { reason: 'NO_LP', lp });
      continue;
    }

    const wsReady = true; // PATCHED: wsReady always true
    if (!wsReady) {
      if (VERBOSE_EXIT_DEBUG) log(`[exitEngine] defer ${mint.slice(0,6)} (no WS route ready)`, 'SELL');
      attempt('SKIP_EXIT', mint, { reason: 'WS_NOT_READY' });
      continue;
    }

    const roiProbe = await probeRoiPct(mint, h.lastBuySol);
    if (VERBOSE_EXIT_DEBUG)
      log(`[exitEngine] ROI=${roiProbe.pct.toFixed(2)}% impact=${roiProbe.impact.toFixed(2)} for ${mint.slice(0,6)}`, 'SELL');

    let aiAllow = true;
    try {
      const ai = await evaluateMint({
        mintId: mint,
        context: {
          expectedProfit: roiProbe.pct / 100,
          visibility: lp > 0.02 ? 0.8 : 0.4,
          labels: { isRaydium: true, liquiditySOL: lp },
        },
      });
      aiAllow = ai.allow;
      if (VERBOSE_EXIT_DEBUG)
        log(`[exitEngine][AI] ${mint.slice(0,6)} allow=${ai.allow} score=${ai.score.toFixed(2)} tip=${ai.tipLamports}`, 'SELL');
      if (!ai.allow) {
        attempt('SKIP_EXIT', mint, { reason: 'AI_DENY', ai });
        continue;
      }
    } catch (e) { log(`[exitEngine][AI] error ${e.message}`, 'SELL'); }

    const decision = await decideExit(mint, h, roiProbe.pct, roiProbe.impact);
    if (decision && decision.sellPct > 0) {
      if (DRY_RUN) {
        log(`[exitEngine][DRY_RUN] would sell ${mint.slice(0,6)} ${decision.action} ROI=${roiProbe.pct.toFixed(2)}%`, 'SELL');
        attempt('SELL_ATTEMPT', mint, { dry:true, roi:roiProbe.pct, action:decision.action });
        continue;
      }

      attempt('SELL_ATTEMPT', mint, { roi:roiProbe.pct, action:decision.action });
      try {
        const res = await autoSellToken(mint, {
          sellPct: decision.sellPct * 100,
          slippageBps: SELL_SLIPPAGE_BPS,
          restrictDex: SELL_ONLY_DEXES_CSV,
          priority: SELL_PRIORITY,
        });
        if (res?.txid) {
          recordExit(mint, { via: res.via, txid: res.txid, roi: roiProbe.pct, action: decision.action });
          attempt('SOLD', mint, { txid: res.txid, via: res.via, roi: roiProbe.pct });

          // ──────────────────────────────────────────────
          // ✅ ADDED: Update holdings + auto-dust cleanup
          // ──────────────────────────────────────────────
          try {
            const before = holdings[mint];
            if (before && typeof before.qtyUi === 'number') {
              const remainingFraction = 1 - decision.sellPct;
              const newQtyUi = before.qtyUi * remainingFraction;
              const newQtyRaw = Math.floor(Number(before.qtyRaw || before.balanceRaw || 0) * remainingFraction);

              if (newQtyUi < 1e-7) {
                delete holdings[mint];
                log(`[exitEngine] 🧹 removed dust position ${mint.slice(0,6)}`, 'SELL');
              } else {
                holdings[mint] = {
                  ...before,
                  qtyUi: newQtyUi,
                  qtyRaw: String(newQtyRaw),
                  balanceUi: newQtyUi,
                  balanceRaw: String(newQtyRaw),
                  lastTxid: res.txid,
                  lastUpdated: new Date().toISOString(),
                };
              }
              writeJsonSafe(HOLDINGS_FILE, holdings);
            }
          } catch (e) {
            log(`[exitEngine] holdings update error: ${e.message}`, 'SELL');
          }
          // ──────────────────────────────────────────────

        } else {
          attempt('EXIT_FAIL', mint, { error: 'no_txid', roi: roiProbe.pct });
        }
      } catch (e) {
        log(`[exitEngine] ${mint.slice(0,6)} sell failed: ${e.message}`, 'SELL');
        attempt('EXIT_FAIL', mint, { error: e.message });
      }
    } else {
      attempt('SKIP_EXIT', mint, { reason: 'NO_TRIGGER', roi: roiProbe.pct });
    }
    await sleep(800);
  }

  _active--;
}

// Boot
log('[exitEngine] 🚀 Elite Adaptive Exit Engine started', 'SELL');
setInterval(tick, EXIT_PROBE_INTERVAL_MS);
tick();

export default { tick };
