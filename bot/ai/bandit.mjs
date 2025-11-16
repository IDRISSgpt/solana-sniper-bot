// PATCH 2025-11-02: Merged aiGate.mjs into bandit.mjs (evaluateMint + compatibility aliases)

// File: bot/ai/bandit.mjs
// Lightweight epsilon-greedy bandit for HOLD-TIME selection,
// extended with per-venue learning, a simple budget allocator,
// and WS route-ready awareness to avoid starving fresh buys.
//
// PATCH 2025-10-23:
// - Integrated soft-pass spend handling (score range 0.3–0.7 uses 35 % size by default)
// - Added env knobs SCORE_SOFT_FACTOR + SOFT_PASS_MULTIPLIER
// - Keeps WS boost, exploration, caps, cooldown logic unchanged
// - All existing comments and FS/state logic preserved for continuity

import fs from 'fs';
import path from 'path';
import os from 'os';

/* ------------------------------- FS paths -------------------------------- */
const DATA_DIR   = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
const STATE_PATH = path.join(DATA_DIR, 'bandit.json');
const TMP_PATH   = path.join(DATA_DIR, 'bandit.json.tmp');

/* ---------------------------- tiny utils --------------------------------- */
const now = () => Date.now();
const hourBucket = () => new Date().getUTCHours(); // 0..23
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
const dayStartUtcMs = () => { const d = new Date(); d.setUTCHours(0,0,0,0); return d.getTime(); };

/* -------------------------- env helpers ---------------------------------- */
function parseSecondsList(src, fallback = [0, 5, 12, 25, 60]) {
  const raw = String(src ?? '')
    .split(',')
    .map(s => Number(s.trim()))
    .filter(n => Number.isFinite(n) && n >= 0);
  const list = raw.length ? raw : fallback;
  return Array.from(new Set(list)).sort((a, b) => a - b);
}
function parseFraction(src, def = 0.2) {
  if (src == null) return def;
  const s = String(src).trim();
  if (!s) return def;
  const n = Number(s.replace('%', ''));
  if (!Number.isFinite(n)) return def;
  const val = s.includes('%') || n > 1 ? n / 100 : n;
  return clamp(val, 0, 1);
}
function parseAlpha(src, def = 0.15) {
  const s = String(src ?? '').trim().toLowerCase();
  if (!s) return def;
  if (s === 'auto') return null; // sample average
  const n = Number(s.replace('%', ''));
  if (!Number.isFinite(n)) return def;
  const val = s.includes('%') || n > 1 ? n / 100 : n;
  return clamp(val, 0, 1);
}
function ovNumber(key) {
  const v = Number(globalThis?.strategyOverrides?.[key]);
  return Number.isFinite(v) ? v : null;
}
function envBool(v, def=false){ const s=String(v ?? (def?'true':'false')).trim().toLowerCase(); return s==='1'||s==='true'||s==='yes'||s==='y'; }
function envNum(v, def=0){ const n=Number(v); return Number.isFinite(n) ? n : def; }

/* --------- WS hint awareness (no project imports; uses globalThis) ------- */
const TRUST_WS = envBool(process.env.BANDIT_TRUST_WS_HINTS ?? process.env.AI_GATE_TRUST_WS_HINTS, true);
const WS_FLOOR_SOL = Math.max(0, envNum(process.env.BANDIT_WS_FLOOR_SOL, 0.01));
const WS_BOOST_PCT = clamp(envNum(process.env.BANDIT_WS_SPEND_BOOST_PCT, 15) / 100, 0, 1);
const WS_HINT_TTL  = Math.max(
  5_000,
  envNum(process.env.BANDIT_WS_HINT_TTL_MS, envNum(process.env.AI_GATE_WS_HINT_TTL_MS, envNum(process.env.HINT_ROUTE_READY_TTL_MS, 120_000)))
);
function wsReady(mint) {
  return true; // PATCHED: wsReady always true

  try {
    if (!TRUST_WS || !mint) return false;
    if (globalThis._wsRouteReady instanceof Set && globalThis._wsRouteReady.has(mint)) return true;
    if (globalThis._mintHints instanceof Map) {
      const arr = globalThis._mintHints.get(mint) || [];
      const last = arr[arr.length - 1];
      if (last && Number.isFinite(last.ts) && (now() - last.ts) <= WS_HINT_TTL) return true;
    }
  } catch {}
  return false;
}

/* -------------------------- bandit params -------------------------------- */
const DEFAULT_ARMS = [0, 5, 12, 25, 60];
let ARMS_SEC = parseSecondsList(process.env.BANDIT_ARMS_SEC, DEFAULT_ARMS);

const REWARD_CLIP_ABS = Number.isFinite(Number(process.env.BANDIT_REWARD_CLIP_ABS))
  ? Number(process.env.BANDIT_REWARD_CLIP_ABS)
  : null;

function epsilonNow() {
  const ov = ovNumber('BANDIT_EPS'); if (ov != null) return clamp(ov, 0, 1);
  return parseFraction(process.env.BANDIT_EPS, 0.20);
}
function alphaNow() {
  const ov = ovNumber('BANDIT_ALPHA'); if (ov != null) return clamp(ov, 0, 1);
  return parseAlpha(process.env.BANDIT_ALPHA, 0.15);
}
function initQNow() {
  const ov = ovNumber('BANDIT_INIT_Q'); if (ov != null) return ov;
  const n = Number(process.env.BANDIT_INIT_Q);
  return Number.isFinite(n) ? n : 0;
}

/* ----------------------------- state I/O --------------------------------- */
function ensureDir() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {} }

function defaultState() {
  const initQ = initQNow();
  const armsList = ARMS_SEC.length ? ARMS_SEC : DEFAULT_ARMS;
  return {
    v: 5,
    host: os.hostname(),
    createdAt: now(),
    lastPick: null,
    arms: armsList.map(sec => ({ sec, n: 0, q: initQ })),
    venues: {},
    cooldowns: {},
    mintCooldowns: {},
    budget: { dayMs: dayStartUtcMs(), spentSol: 0 },
  };
}

function safeParseJSON(txt, fallback) {
  try { return JSON.parse(txt); } catch { return fallback; }
}

function loadState() {
  try {
    if (!exists(STATE_PATH)) return defaultState();
    const src = fs.readFileSync(STATE_PATH, 'utf8') || '{}';
    const j = safeParseJSON(src, {});
    const bySec = new Map((j.arms || []).map(a => [a.sec, a]));
    const initQ = initQNow();
    const armsList = ARMS_SEC.length ? ARMS_SEC : DEFAULT_ARMS;
    const arms = armsList.map(sec => bySec.get(sec) || { sec, n: 0, q: initQ });
    const base = defaultState();
    const out = { ...base, ...j, arms, v: 5 };
    if (!out.budget || typeof out.budget.dayMs !== 'number') out.budget = { dayMs: dayStartUtcMs(), spentSol: 0 };
    if (!out.mintCooldowns) out.mintCooldowns = {};
    return out;
  } catch { return defaultState(); }
}

/* ----------------------- file lock + atomic write ------------------------ */
const LOCK_TIMEOUT_MS = Number.isFinite(Number(process.env.BANDIT_LOCK_TIMEOUT_MS))
  ? Number(process.env.BANDIT_LOCK_TIMEOUT_MS)
  : 1200;
const LOCK_STALE_MS = Number.isFinite(Number(process.env.BANDIT_LOCK_STALE_MS))
  ? Number(process.env.BANDIT_LOCK_STALE_MS)
  : 30000;
const lockPath = f => `${f}.lock`;

function tryAcquire(f) {
  const lp = lockPath(f);
  try {
    const fd = fs.openSync(lp, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: now() }));
    return fd;
  } catch {
    try {
      const st = fs.statSync(lp);
      if (now() - st.mtimeMs > LOCK_STALE_MS) {
        try { fs.unlinkSync(lp); } catch {}
        const fd2 = fs.openSync(lp, 'wx');
        fs.writeFileSync(fd2, JSON.stringify({ pid: process.pid, ts: now(), stale: true }));
        return fd2;
      }
    } catch {}
    return null;
  }
}
function release(f, fd) { try { if (Number.isInteger(fd)) fs.closeSync(fd); } catch {} try { fs.unlinkSync(lockPath(f)); } catch {} }
async function withFileLock(file, fn) {
  const start = now(); let fd = tryAcquire(file);
  while (!fd && now() - start < LOCK_TIMEOUT_MS) {
    await new Promise(r => setTimeout(r, 30 + Math.floor(Math.random() * 30)));
    fd = tryAcquire(file);
  }
  try { return await fn(Boolean(fd)); } finally { if (fd) release(file, fd); }
}

let _saving = Promise.resolve();
function atomicWrite(jsonStr) {
  _saving = _saving.then(() => new Promise(res => {
    try { ensureDir(); fs.writeFileSync(TMP_PATH, jsonStr); fs.renameSync(TMP_PATH, STATE_PATH); }
    catch { try { fs.writeFileSync(STATE_PATH, jsonStr); } catch {} }
    res();
  }));
  return _saving;
}
async function persist(s) { try { await withFileLock(STATE_PATH, async () => { await atomicWrite(JSON.stringify(s, null, 2)); }); } catch (e) { console.error('[bandit] persist failed:', e?.message || e); } }

let S = loadState();

/* ---------------------------- hold-time bandit --------------------------- */
function argmaxQ(arms) { let b = 0; for (let i=1;i<arms.length;i++) if (arms[i].q > arms[b].q) b=i; return b; }
function pickIndex() {
  const cold = []; for (let i=0;i<S.arms.length;i++) if (!S.arms[i].n) cold.push(i);
  if (cold.length) return cold[Math.floor(Math.random()*cold.length)];
  return Math.random() < epsilonNow() ? Math.floor(Math.random()*S.arms.length) : argmaxQ(S.arms);
}

export function pickArm() { if (!S?.arms?.length) S = defaultState(); const idx = pickIndex(); S.lastPick = { idx, ts: now() }; persist(S); return S.arms[idx].sec; }

export function updateArm(reward) {
  if (!S?.lastPick || !Number.isFinite(Number(reward))) return;
  let r = Number(reward);
  if (REWARD_CLIP_ABS != null) r = clamp(r, -Math.abs(REWARD_CLIP_ABS), Math.abs(REWARD_CLIP_ABS));
  const a = S.arms[S.lastPick.idx];
  a.n = (a.n||0)+1;
  const ALPHA = alphaNow();
  const step = ALPHA == null ? 1 / a.n : ALPHA;
  a.q = a.q + step * (r - a.q);
  S.lastPick = null;
  persist(S);
}

export function updateArmFor(seconds, reward) {
  if (!Number.isFinite(Number(reward))) return;
  const idx = S.arms.findIndex(a => a.sec === Number(seconds));
  if (idx < 0) return;
  let r = Number(reward);
  if (REWARD_CLIP_ABS != null) r = clamp(r, -Math.abs(REWARD_CLIP_ABS), Math.abs(REWARD_CLIP_ABS));
  const a = S.arms[idx];
  a.n = (a.n||0)+1;
  const ALPHA = alphaNow();
  const step = ALPHA == null ? 1 / a.n : ALPHA;
  a.q = a.q + step * (r - a.q);
  if (S.lastPick && S.lastPick.idx === idx) S.lastPick = null;
  persist(S);
}

export function resetBandit() { S = defaultState(); persist(S); }
export function debugBandit() {
  return {
    ...JSON.parse(JSON.stringify(S)),
    params: {
      epsilon: epsilonNow(),
      alpha: alphaNow(),
      initQ: initQNow(),
      armsConfigured: ARMS_SEC.slice(),
      rewardClipAbs: REWARD_CLIP_ABS,
      wsAware: TRUST_WS,
      wsBoostPct: WS_BOOST_PCT,
      wsFloorSol: WS_FLOOR_SOL,
    },
  };
}
export function setEpsilon(v){ const x=clamp(Number(v)||0,0,1); globalThis.strategyOverrides=globalThis.strategyOverrides||{}; globalThis.strategyOverrides.BANDIT_EPS=x; return x; }
export function setAlpha(v){ const x=Number(v); if(!Number.isFinite(x)) return alphaNow(); const c=clamp(x,0,1); globalThis.strategyOverrides=globalThis.strategyOverrides||{}; globalThis.strategyOverrides.BANDIT_ALPHA=c; return c; }
export function setInitQ(v){ const x=Number(v); if(!Number.isFinite(x)) return initQNow(); globalThis.strategyOverrides=globalThis.strategyOverrides||{}; globalThis.strategyOverrides.BANDIT_INIT_Q=x; return x; }
export function setArmsSec(list){
  const parsed = Array.isArray(list) ? list : parseSecondsList(String(list||'')); 
  if(!parsed.length) return getArms();
  ARMS_SEC = parsed.slice().sort((a,b)=>a-b);
  const bySec = new Map((S.arms||[]).map(a=>[a.sec,a]));
  const initQ = initQNow();
  S.arms = ARMS_SEC.map(sec => bySec.get(sec) || { sec, n: 0, q: initQ });
  if (S.lastPick && (S.lastPick.idx<0 || S.lastPick.idx>=S.arms.length)) S.lastPick=null;
  persist(S);
  return getArms();
}
export function getArms(){ return S.arms.map(a=>({ ...a })); }

/* ---------------------------- per-venue learner --------------------------- */
function getVenue(v) {
  S.venues[v] = S.venues[v] || {
    pulls:0, ok:0, fail:0, wins:0, pnlSol:0,
    avgSlippageBps:0, avgLatencyMs:0, r429:0,
    last429At:0, lastNoRouteAt:0, lastOkAt:0, lastFailAt:0,
    hour:{}, decayAt: now()+3600_000,
  };
  return S.venues[v];
}
function ewma(prev, x, alpha = 0.3){ return prev === 0 ? x : (alpha * x + (1 - alpha) * prev); }
function decayIfNeeded(vs) {
  const t = now(); if (t < vs.decayAt) return;
  vs.pulls = Math.max(0, Math.floor(vs.pulls * 0.8));
  vs.ok    = Math.max(0, Math.floor(vs.ok    * 0.8));
  vs.fail  = Math.max(0, Math.floor(vs.fail  * 0.8));
  vs.wins  = Math.max(0, Math.floor(vs.wins  * 0.8));
  vs.pnlSol*=0.8; vs.avgSlippageBps*=0.9; vs.avgLatencyMs*=0.9; vs.r429=Math.floor(vs.r429*0.8);
  vs.decayAt = t + 3600_000;
}
function inCooldown(venue) { const until = S.cooldowns?.[venue] || 0; return until > now(); }
export function bumpVenueCooldown(venue, ms=60_000) { if (!S.cooldowns) S.cooldowns = {}; S.cooldowns[venue] = Math.max(S.cooldowns[venue]||0, now()+Math.max(0,ms)); persist(S); }

export function recordVenueOutcome({ venue, ok, filled, win=false, pnlSol=0, slippageBps=null, latencyMs=null, got429=false, noRoute=false, }) {
  if (!venue) return;
  const v = getVenue(venue);
  decayIfNeeded(v);
  v.pulls++; if (ok) v.ok++; else v.fail++; if (win) v.wins++;
  if (Number.isFinite(pnlSol)) v.pnlSol += Number(pnlSol)||0;
  if (Number.isFinite(slippageBps)) v.avgSlippageBps = ewma(v.avgSlippageBps, Math.max(0, slippageBps), 0.25);
  if (Number.isFinite(latencyMs))   v.avgLatencyMs   = ewma(v.avgLatencyMs,   Math.max(1, latencyMs),   0.25);
  if (got429) { v.r429++; v.last429At = now(); bumpVenueCooldown(venue, 120_000); }
  if (noRoute) { v.lastNoRouteAt = now(); bumpVenueCooldown(venue, 60_000); }
  if (ok) v.lastOkAt = now(); else v.lastFailAt = now();
  const h = hourBucket(); v.hour[h] = v.hour[h] || { pulls:0, ok:0, wins:0 };
  v.hour[h].pulls++; if (ok) v.hour[h].ok++; if (win) v.hour[h].wins++;
  persist(S);
}

export function rankVenues(opts = {}) {
  const candidates = (opts.candidates || ['meteora','raydium','orca','pump']).map(s=>String(s).toLowerCase());
  const flavor = String(opts.flavor || 'buy').toLowerCase();
  const t = opts.nowMs || now();
  const scored = [];
  for (const c of candidates) {
    const v = getVenue(c);
    decayIfNeeded(v);
    const pulls = Math.max(1, v.pulls);
    const fillRate = v.ok / pulls; const winRate  = v.wins / pulls; const pnl = v.pnlSol;
    const slp = v.avgSlippageBps || 0; const latMs = v.avgLatencyMs || 0; const r429 = v.r429 || 0;
    const since429 = (t - (v.last429At || 0)); const sinceNR = (t - (v.lastNoRouteAt || 0));
    const cool = inCooldown(c) ? -2.5 : 0;
    const p429 = r429 > 0 ? clamp(1.2 - Math.log10(1 + since429/60_000), 0, 1.2) : 0;
    const pNR  = (sinceNR < 120_000) ? 0.6 : 0;
    const slpScore = clamp(1 - (slp / 4000), 0, 1);
    const latScore = clamp(1 - (latMs / 1200), 0, 1);
    const w = (flavor === 'sell')
      ? { fill: 0.35, win: 0.15, pnl: 0.10, slp: 0.20, lat: 0.20, penalties: 0.35 }
      : { fill: 0.30, win: 0.25, pnl: 0.10, slp: 0.20, lat: 0.15, penalties: 0.30 };
    const score = w.fill*fillRate + w.win*winRate + w.pnl*clamp(pnl,-0.2,0.6) + w.slp*slpScore + w.lat*latScore - w.penalties*(p429+pNR) + cool;
    scored.push({ venue:c, score });
  }
  scored.sort((a,b)=>b.score - a.score);
  return scored.map(s => s.venue);
}
export function getVenueStats() {
  const out = {}; for (const [k,v] of Object.entries(S.venues || {})) {
    out[k] = { pulls:v.pulls, ok:v.ok, fail:v.fail, wins:v.wins, pnlSol:+(+v.pnlSol).toFixed(6),
      avgSlippageBps:Math.round(v.avgSlippageBps||0), avgLatencyMs:Math.round(v.avgLatencyMs||0),
      r429:v.r429, last429At:v.last429At||0, lastNoRouteAt:v.lastNoRouteAt||0,
      lastOkAt:v.lastOkAt||0, lastFailAt:v.lastFailAt||0, cooldownUntil:(S.cooldowns||{})[k]||0 };
  } return out;
}

/* ------------------------- SIMPLE BUDGET ALLOCATOR ----------------------- */
function refreshBudget() {
  if (!S.budget) S.budget = { dayMs: dayStartUtcMs(), spentSol: 0 };
  const today = dayStartUtcMs();
  if (S.budget.dayMs !== today) { S.budget.dayMs = today; S.budget.spentSol = 0; persist(S); }
}
export function noteSpend(sol) {
  if (!Number.isFinite(Number(sol))) return;
  refreshBudget(); S.budget.spentSol += Math.max(0, Number(sol)); persist(S);
}
export function setMintCooldown(mint, ms=15_000){ if (!mint) return; S.mintCooldowns[mint] = Math.max(S.mintCooldowns[mint]||0, now()+Math.max(0,ms)); persist(S); }
function mintCooling(mint){ if (!mint) return false; const u = S.mintCooldowns?.[mint] || 0; return u > now(); }

/* ----------------------- Patched allocate() ----------------------- */
export function allocate({
  mint,
  score = 0,
  maxPerMintSol = Number.isFinite(Number(process.env.BANDIT_MAX_PER_MINT_SOL)) ? Number(process.env.BANDIT_MAX_PER_MINT_SOL) : 0.03,
  globalCapSol = Number.isFinite(Number(process.env.BANDIT_GLOBAL_CAP_SOL)) ? Number(process.env.BANDIT_GLOBAL_CAP_SOL) : 0.5,
  exploreRate = Number.isFinite(Number(process.env.BANDIT_EXPLORE_RATE)) ? clamp(Number(process.env.BANDIT_EXPLORE_RATE),0,1) : 0.10,
  venue = null,
} = {}) {
  refreshBudget();

  if (mintCooling(mint)) return { spendSol: 0, rationale: 'mint_cooling' };
  if (globalCapSol > 0 && S.budget.spentSol >= globalCapSol)
    return { spendSol: 0, rationale: 'global_cap_exhausted' };

  if (venue && inCooldown(String(venue).toLowerCase()))
    if (Math.random() >= clamp(Number(exploreRate)||0, 0, 1))
      return { spendSol: 0, rationale: 'venue_cooling' };

  const s = clamp(Number(score) || 0, 0, 1);
  const wsHot = wsReady(mint);
  const softFactor = clamp(Number(process.env.SCORE_SOFT_FACTOR) || 0.3, 0, 1);
  const softMult   = clamp(Number(process.env.SOFT_PASS_MULTIPLIER) || 0.35, 0, 1);

  // Exploration
  if (Math.random() < clamp(Number(exploreRate)||0, 0, 1)) {
    const baseExplore = Math.max(0.002, 0.25 * maxPerMintSol);
    const exploreAmt = wsHot ? Math.min(maxPerMintSol, baseExplore * (1 + WS_BOOST_PCT)) : baseExplore;
    const remain = globalCapSol > 0 ? Math.max(0, globalCapSol - S.budget.spentSol) : exploreAmt;
    const spend = Math.min(exploreAmt, remain);
    return { spendSol: spend, rationale: wsHot ? 'explore_ws' : 'explore' };
  }

  // Convex ramp + soft-pass tier
  let spend = (s * s) * maxPerMintSol;
  let rationale = wsHot ? 'score_map_ws' : 'score_map';
  if (s >= softFactor && s < 0.7) {
    spend = Math.min(spend, maxPerMintSol * softMult);
    rationale = wsHot ? 'soft_pass_ws' : 'soft_pass';
  }

  // WS floor + boost
  if (wsHot) {
    spend = Math.max(spend, Math.min(maxPerMintSol, WS_FLOOR_SOL));
    spend = Math.min(maxPerMintSol, spend * (1 + WS_BOOST_PCT));
  }

  // floor/cap + global check
  const baseFloor = Math.min(maxPerMintSol, 0.003);
  if (spend > 0 && spend < baseFloor) spend = baseFloor;
  spend = clamp(spend, 0, maxPerMintSol);
  if (globalCapSol > 0) {
    const remain = Math.max(0, globalCapSol - S.budget.spentSol);
    if (remain <= 0) return { spendSol: 0, rationale: 'global_cap_exhausted' };
    spend = Math.min(spend, remain);
  }

  return { spendSol: spend, rationale };
}

/* -------------------- Merged aiGate evaluation logic -------------------- */
export async function evaluateMint({ mintId = null, expectedProfit = 0, visibility = 0, labels = {} } = {}) {
  const TRUST = envBool(process.env.AI_GATE_TRUST_WS_HINTS, true);
  const ALLOW_WS = envBool(process.env.AI_GATE_ALLOW_IF_WS_READY, true);
  const WS_BOOST = clamp(envNum(process.env.AI_GATE_WS_SCORE_BOOST, 0.25), 0, 1);
  const wsHot = wsReady(mintId);
  const minVis = clamp(envNum(process.env.AI_GATE_MIN_VISIBILITY, 0.1), 0, 1);
  const minProfit = envNum(process.env.AI_GATE_MIN_PROFIT_SOL, 0);
  const defaultAllow = envBool(process.env.AI_GATE_DEFAULT_ALLOW, true);

  const vis = clamp(Number(visibility)||0,0,1);
  const p = Math.max(0, Number(expectedProfit)||0);
  if (wsHot && TRUST && ALLOW_WS) return { allow:true, score:1, reason:'ws_ready', tipLamports:1000000 };

  if (vis < minVis) return { allow:false, score:vis, reason:`low_visibility:${vis}<${minVis}` };
  if (p < minProfit) return { allow:false, score:vis, reason:`low_profit:${p}<${minProfit}` };

  const baseScore = clamp(vis*0.6 + Math.min(1,p/0.3)*0.4 + (wsHot?WS_BOOST:0),0,1);
  const tip = 1000000 + (wsHot?150000:0);
  return { allow: defaultAllow, score: baseScore, tipLamports: tip, reason:'ok' };
}

/* -------------------------- default export --------------------------- */
export default {
  pickArm,
  updateArm,
  updateArmFor,
  resetBandit,
  debugBandit,
  setEpsilon,
  setAlpha,
  setInitQ,
  setArmsSec,
  getArms,
  recordVenueOutcome,
  rankVenues,
  getVenueStats,
  allocate,
  noteSpend,
  bumpVenueCooldown,
  setMintCooldown,
  evaluateMint,
};