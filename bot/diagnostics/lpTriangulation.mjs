// File: bot/diagnostics/lpTriangulation.mjs
// Stage 2 — LP Triangulation (DLMM + Raydium + Jupiter + Dexscreener)
// Safe: all imports are optional. Writes doctor telemetry & decisionTrace entries.

import fs from "fs";
import path from "path";

const BASE = path.resolve(process.cwd(), "data", "doctor");
const OUT = path.join(BASE, "lp-triangulation.json");
try { fs.mkdirSync(BASE, { recursive: true }); } catch {}

let traceBuyDecision;
try { ({ traceBuyDecision } = await import("./decisionTrace.mjs")); } catch {}

const WSOL = "So11111111111111111111111111111111111111112";

// TTL cache
const TTL_MS = Number(process.env.LP_TRI_TTL_MS ?? 10_000);
const cache = new Map(); // mint -> { t, res }

function now() { return Date.now(); }
function write(json) {
  try { fs.writeFileSync(OUT, JSON.stringify(json, null, 2)); } catch {}
}

async function safe(fn, fallback = null) {
  try { return await fn(); } catch { return fallback; }
}

async function fromMeteoraIndexer(mint) {
  // Optional: if you have a DLMM helper
  try {
    const mod = await import("../utils/getDLMMIndex.mjs").catch(()=>null);
    if (!mod || typeof mod.getDLMMForMint !== "function") return null;
    const r = await mod.getDLMMForMint(mint).catch(()=>null);
    // Expect r?.liquiditySol or r?.lpSol; fallback to 0 if absent
    const lp = Number(r?.liquiditySol ?? r?.lpSol ?? 0);
    return Number.isFinite(lp) ? lp : 0;
  } catch { return null; }
}

async function fromRaydiumHint(mint) {
  // Optional: if raydiumSwapRaw provides a pool snapshot helper
  try {
    const mod = await import("../utils/raydiumSwapRaw.mjs").catch(()=>null);
    if (!mod || typeof mod.getRaydiumLpForMint !== "function") return null;
    const v = await mod.getRaydiumLpForMint(mint).catch(()=>null);
    const n = Number(v ?? 0);
    return Number.isFinite(n) ? n : 0;
  } catch { return null; }
}

async function fromJupiterEstimate(mint) {
  // Uses your existing getJupLpEstimate helper if present
  try {
    const mod = await import("../utils/getJupLpEstimate.mjs").catch(()=>null);
    if (!mod || typeof mod.default !== "function") return null;
    const n = await mod.default(mint).catch(()=>0);
    const x = Number(n ?? 0);
    return Number.isFinite(x) ? x : 0;
  } catch { return null; }
}

async function fromDexscreener(mint) {
  try {
    const mod = await import("../utils/getDexscreenerSnapshot.mjs").catch(()=>null);
    if (!mod || typeof mod.default !== "function") return null;
    const snap = await mod.default(mint).catch(()=>null);
    if (!snap) return 0;

    // Prefer lpBest if present
    let best = Number(snap.lpBest ?? 0);
    if (!Number.isFinite(best) || best <= 0) best = 0;

    // If lpBest missing, inspect pairs to extract WSOL side liquidity
    if (best <= 0 && Array.isArray(snap.pairs)) {
      for (const p of snap.pairs) {
        try {
          const base = p?.baseToken?.address;
          const quote = p?.quoteToken?.address;
          if (base === WSOL && p?.liquidity?.base) best = Math.max(best, Number(p.liquidity.base));
          if (quote === WSOL && p?.liquidity?.quote) best = Math.max(best, Number(p.liquidity.quote));
        } catch {}
      }
    }
    return Number.isFinite(best) ? best : 0;
  } catch { return null; }
}

function pickBest(sources) {
  // Strategy: prefer DLMM > Raydium > Jupiter > Dexscreener
  const order = ["meteora", "raydium", "jupiter", "dexscreener"];
  for (const k of order) {
    const v = Number(sources[k] ?? 0);
    if (Number.isFinite(v) && v > 0) return { lpSol: v, preferred: k };
  }
  // all zero → 0
  return { lpSol: 0, preferred: "none" };
}

export async function triangulateLp(mint, { record = true } = {}) {
  if (!mint) return { lpSol: 0, preferred: "none", sources: {} };

  const hit = cache.get(mint);
  if (hit && now() - hit.t <= TTL_MS) return hit.res;

  const [m, r, j, d] = await Promise.all([
    safe(()=>fromMeteoraIndexer(mint), 0),
    safe(()=>fromRaydiumHint(mint), 0),
    safe(()=>fromJupiterEstimate(mint), 0),
    safe(()=>fromDexscreener(mint), 0),
  ]);

  const sources = {
    meteora: Number(m ?? 0),
    raydium: Number(r ?? 0),
    jupiter: Number(j ?? 0),
    dexscreener: Number(d ?? 0),
  };

  const picked = pickBest(sources);
  const res = { mint, ...picked, sources, ts: new Date().toISOString() };
  cache.set(mint, { t: now(), res });

  // Write rolling file
  let json = [];
  try {
    if (fs.existsSync(OUT)) json = JSON.parse(fs.readFileSync(OUT, "utf8"));
  } catch {}
  if (!Array.isArray(json)) json = [];
  json.push(res);
  if (json.length > 200) json = json.slice(-200);
  write(json);

  // decision trace (optional)
  if (record && typeof traceBuyDecision === "function") {
    traceBuyDecision({
      mint,
      reason: picked.lpSol > 0 ? "LP_TRI_OK" : "LP_TRI_ZERO",
      details: { ...sources, picked: picked.preferred, lpSol: picked.lpSol }
    });
  }

  return res;
}

// CLI: node bot/diagnostics/lpTriangulation.mjs <MINT>
if (import.meta.url === `file://${process.argv[1]}`) {
  const mint = process.argv[2];
  triangulateLp(mint, { record: true }).then(r=>{
    console.log(JSON.stringify(r, null, 2));
    process.exit(0);
  }).catch(e=>{ console.error(e); process.exit(1); });
}
