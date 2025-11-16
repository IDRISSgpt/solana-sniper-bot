// scripts/autosell-lite.mjs
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import bs58 from 'bs58';
import {
  Connection,
  PublicKey,
  Keypair,
  VersionedTransaction,
  LAMPORTS_PER_SOL,
} from '@solana/web3.js';

// ---------- ENV helpers ----------
const BOOL = (v, d = false) => (v == null ? d : /^(1|true|yes|on)$/i.test(String(v)));
const NUM = (name, d) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) ? v : d;
};
const pickRpc = () => {
  const first = (process.env.RPC_URLS || '').split(',').map(s => s.trim()).find(Boolean);
  return first || process.env.RPC_URL || 'https://api.mainnet-beta.solana.com';
};
const parsePcts = (s, def) =>
  (s || def)
    .split(',')
    .map(x => Number(String(x).trim()))
    .filter(x => Number.isFinite(x) && x > 0 && x <= 100);

// ---------- Wallet / Connection ----------
function loadKeypair() {
  // JSON array in WALLET_SECRET_KEY / SECRET_KEY
  const rawArr = process.env.WALLET_SECRET_KEY || process.env.SECRET_KEY || process.env.WALLET_SECRETARRAY;
  if (rawArr) {
    const arr = Array.isArray(rawArr) ? rawArr : JSON.parse(rawArr);
    return Keypair.fromSecretKey(new Uint8Array(arr));
  }
  // Base58 in WALLET_PRIVATE_KEY / PRIVATE_KEY
  const b58 = process.env.WALLET_PRIVATE_KEY || process.env.PRIVATE_KEY || '';
  if (b58.trim()) return Keypair.fromSecretKey(bs58.decode(b58.trim()));
  // Keypair file path
  const kpPath = process.env.KEYPAIR_PATH;
  if (kpPath && fs.existsSync(kpPath)) {
    const arr = JSON.parse(fs.readFileSync(kpPath, 'utf8'));
    return Keypair.fromSecretKey(new Uint8Array(arr));
  }
  throw new Error('No wallet secret provided. Set WALLET_SECRET_KEY (JSON array) or WALLET_PRIVATE_KEY (base58).');
}

const KP = loadKeypair();
const owner = KP.publicKey;
const RPC = pickRpc();
const conn = new Connection(RPC, { commitment: 'confirmed' });

// ---------- Config knobs ----------
const LOOP_MS = NUM('AUTOSELL_LOOP_MS', 4000);
const MAX_IMPACT_PCT = NUM('MAX_SELL_IMPACT_PCT', 80);
const MAX_SLIPPAGE_BPS = NUM('MAX_SLIPPAGE_BPS', 300); // 3%
const TAKE_PROFIT_PCT = NUM('TAKE_PROFIT_PCT', 5);
const TP1_PCT = NUM('TP1_PCT', 50);
const TP1_SELL_PCT = NUM('TP1_SELL_PCT', 100);
const TRAIL_START_PCT = NUM('TRAIL_START_PCT', 10);
const TRAIL_GIVEBACK_PCT = NUM('TRAIL_GIVEBACK_PCT', 4);

const FORCE_EXIT = BOOL(process.env.FORCE_EXIT, false);
const FORCE_MINTS = (process.env.FORCE_MINTS || '').split(',').map(s=>s.trim()).filter(Boolean);

const SEED_BASELINE_DISCOUNT_PCT = NUM('SEED_BASELINE_DISCOUNT_PCT', 40);
const OUT_MINTS = (
  process.env.OUT_MINTS ||
  'So11111111111111111111111111111111111111112,EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v,Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
).split(',').map(s => s.trim()).filter(Boolean);

const SELL_CHUNK_PCTS = parsePcts(process.env.SELL_CHUNK_PCTS, '100,75,50,25,10,5,2,1'); // try in order
const JUP_ALLOW_INTERMEDIATES = BOOL(process.env.JUP_ALLOW_INTERMEDIATES, true);

const BASE_DB = path.join(process.cwd(), 'data', 'autosell-baselines.json');
const NAT_SOL = 'So11111111111111111111111111111111111111112';

// ---------- Baselines store ----------
function loadJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return def; }
}
function saveJson(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj, null, 2));
  } catch (e) {
    log('warn', `failed to save ${file}: ${e.message}`);
  }
}
const baselines = loadJson(BASE_DB, {}); // { [mint]: { baselineSol, peakSol } }

// ---------- Logging ----------
function log(level, ...args) {
  const pref = 'AUTOSELL-LITE';
  const line = `[${pref}] ${args.join(' ')}`;
  const out = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  out(line);
}
const pretty = (n, d = 6) => Number(n).toFixed(d);

// ---------- Jupiter helpers ----------
function buildJupPriority() {
  const mode = String(process.env.PRIORITY_MODE || 'level').toLowerCase();
  if (mode === 'auto') return 'auto';

  const maxLamports = NUM('PRIORITY_MAX_LAMPORTS', 10_000_000); // 0.01 SOL cap
  const priorityLevel = String(process.env.PRIORITY_LEVEL || 'veryHigh'); // medium|high|veryHigh
  const global = BOOL(process.env.PRIORITY_GLOBAL, false);
  return {
    priorityLevelWithMaxLamports: {
      maxLamports,
      priorityLevel,
      global,
    },
  };
}

async function jupQuote({ inMint, outMint, amountAtoms, slippageBps = MAX_SLIPPAGE_BPS }) {
  const url = new URL('https://quote-api.jup.ag/swap/v1/quote');
  url.searchParams.set('inputMint', inMint);
  url.searchParams.set('outputMint', outMint);
  url.searchParams.set('amount', String(amountAtoms));
  url.searchParams.set('slippageBps', String(slippageBps));
  // allow intermediates unless explicitly disabled
  url.searchParams.set('restrictIntermediateTokens', JUP_ALLOW_INTERMEDIATES ? 'false' : 'true');
  url.searchParams.set('onlyDirectRoutes', 'false');

  const res = await fetch(url, { method: 'GET' });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  if (!data || !data.routePlan || !data.outAmount) return null;

  let impactPct = 0;
  if (typeof data.priceImpactPct === 'number') impactPct = Math.abs(data.priceImpactPct * 100);
  else if (typeof data.priceImpactPct === 'string') impactPct = Math.abs(parseFloat(data.priceImpactPct) * 100) || 0;

  const routes = Array.isArray(data.routePlan) ? data.routePlan.length : 0;
  return { data, routes, impactPct };
}

async function jupSwap({ quoteResponse }) {
  const body = {
    quoteResponse,
    userPublicKey: owner.toBase58(),
    dynamicComputeUnitLimit: true,
    dynamicSlippage: { maxBps: Math.min(MAX_SLIPPAGE_BPS, 1000) },
    prioritizationFeeLamports: buildJupPriority(),
  };

  const res = await fetch('https://quote-api.jup.ag/swap/v1/swap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    let errJson = {};
    try { errJson = await res.json(); } catch {}
    throw new Error(`swap ${res.status} ${res.statusText} :: ${JSON.stringify(errJson)}`);
  }
  const json = await res.json();
  if (!json?.swapTransaction) throw new Error('swap response missing swapTransaction');
  return json.swapTransaction;
}

async function sendTx(base64Tx) {
  const raw = Buffer.from(base64Tx, 'base64');
  const tx = VersionedTransaction.deserialize(raw);
  tx.sign([KP]);
  const sig = await conn.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    maxRetries: 4,
    preflightCommitment: 'confirmed',
  });
  await conn.confirmTransaction(sig, 'confirmed');
  return sig;
}

// ---------- Token helpers ----------
const TOKEN_PROGRAMS = [
  { id: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'), label: 'SPL-Token' },
  { id: new PublicKey('TokenzQdBNbLqP5VEhGzZ6xW2YfQwJtZvbBMmahGH5q'), label: 'Token-2022' },
];

async function getHoldings() {
  const list = [];
  for (const { id: programId, label } of TOKEN_PROGRAMS) {
    try {
      const { value } = await conn.getParsedTokenAccountsByOwner(
        owner,
        { programId },
        'confirmed'
      );
      for (const it of value) {
        const info = it?.account?.data?.parsed?.info;
        const mint = info?.mint;
        const tok = info?.tokenAmount;
        if (!mint || !tok) continue;
        const decimals = Number(tok.decimals || 0);
        const ui = Number(tok.uiAmount || 0);
        const atoms = BigInt(tok.amount || '0');
        if (ui <= 0 || atoms <= 0n) continue;
        list.push({ mint, decimals, ui, atoms });
      }
    } catch (e) {
      log('warn', `token scan skip program ${label} (${programId.toBase58()}): ${String(e.message)}`);
      continue;
    }
  }
  return list;
}

// Use SOL quotes for baseline/trailing signals
async function bestQuoteToSol({ inMint, atoms }) {
  const q = await jupQuote({ inMint, outMint: NAT_SOL, amountAtoms: atoms });
  if (!q) return null;
  const sol = Number(q.data.outAmount) / LAMPORTS_PER_SOL;
  return { ...q, outMint: NAT_SOL, outAmount: q.data.outAmount, solOut: sol };
}

// ---------- Decision logic ----------
function ensureBaseline(mint, solOut) {
  if (!baselines[mint]) {
    const discount = 1 - (SEED_BASELINE_DISCOUNT_PCT / 100);
    const base = solOut * Math.max(0.01, discount);
    baselines[mint] = { baselineSol: base, peakSol: base };
    saveJson(BASE_DB, baselines);
    log('log', `seeded baseline ${mint} baselineSol= ${pretty(base, 6)}`);
  }
}
function updatePeaks(mint, solOut) {
  const rec = baselines[mint];
  if (!rec) return;
  if (solOut > rec.peakSol) {
    rec.peakSol = solOut;
    saveJson(BASE_DB, baselines);
  }
}
function computeSignals(mint, solOut) {
  const rec = baselines[mint];
  if (!rec) return { changePct: 0, trailOffPct: 0, peak: 0 };
  const changePct = rec.baselineSol > 0 ? ((solOut - rec.baselineSol) / rec.baselineSol) * 100 : 0;
  const trailOffPct = rec.peakSol > 0 ? ((rec.peakSol - solOut) / rec.peakSol) * 100 : 0;
  return { changePct, trailOffPct, peak: rec.peakSol };
}
function wantsForceExit(mint) {
  if (!FORCE_EXIT) return false;
  if (FORCE_MINTS.length === 0) return true;
  return FORCE_MINTS.includes(mint);
}
function pickSellPortion({ changePct, trailOffPct }) {
  if (changePct >= TP1_PCT) return TP1_SELL_PCT;
  if (changePct >= TAKE_PROFIT_PCT) return 100;
  if (changePct >= TRAIL_START_PCT && trailOffPct >= TRAIL_GIVEBACK_PCT) return 100;
  return 0;
}

// ---------- Quote finder with chunks ----------
function atomsPct(totalAtoms, pct) {
  return (totalAtoms * BigInt(Math.max(1, Math.min(100, Math.floor(pct))))) / 100n;
}

async function findBestRouteWithChunks({ mint, totalAtoms }) {
  for (const outMint of OUT_MINTS) {
    for (const pct of SELL_CHUNK_PCTS) {
      const atoms = atomsPct(totalAtoms, pct);
      if (atoms <= 0n) continue;

      const q = await jupQuote({ inMint: mint, outMint, amountAtoms: atoms });
      if (!q) continue;
      if (q.impactPct > MAX_IMPACT_PCT) {
        // too much impact for this chunk; try a smaller chunk
        continue;
      }
      // Found an acceptable route
      const atomsUsed = q.data.inAmount || atoms.toString();
      const inDec = Number(q.data?.inputMintDecimals ?? 6);
      const uiIn = Number(atomsUsed) / (10 ** inDec);

      log('log', `quote ok in=${pretty(uiIn, 4)} (${atomsUsed} atoms) to ${outMint} routes=${q.routes} impact=${pretty(q.impactPct, 2)}% (chunk=${pct}%)`);
      return { quoteResponse: q.data, outMint, impactPct: q.impactPct, routes: q.routes, atomsUsed, chunkPct: pct };
    }
  }
  return null;
}

// ---------- Selling ----------
async function trySell({ mint, atoms, decimals, label }) {
  const best = await findBestRouteWithChunks({ mint, totalAtoms: atoms });
  if (!best) {
    log('log', `no route ${mint}`);
    return { ok: false, reason: 'no-route' };
  }

  const { quoteResponse, impactPct, routes, outMint, atomsUsed, chunkPct } = best;

  try {
    log('log', `${label} ${mint} ${chunkPct}% routes=${routes} impact=${pretty(impactPct, 2)}% out=${outMint} atomsUsed=${atomsUsed}`);
    const swapTxB64 = await jupSwap({ quoteResponse });
    const sig = await sendTx(swapTxB64);
    log('log', `swap sig ${sig}`);
    return { ok: true, sig };
  } catch (e) {
    log('error', `swap error ${mint} ${e.message}`);
    return { ok: false, reason: e.message };
  }
}

// ---------- Main loop ----------
async function loopOnce() {
  log(
    'log',
    `starting — loop ${LOOP_MS} ms | wallet ${owner.toBase58()} | rpc ${RPC} | seedDiscount ${SEED_BASELINE_DISCOUNT_PCT} % | forceExit= ${FORCE_EXIT ? 1 : 0} | outMints= ${OUT_MINTS.join(',')}`
  );

  const holdings = await getHoldings();

  for (const h of holdings) {
    const { mint, decimals, ui, atoms } = h;

    // Skip if this mint is already a target out mint
    if (OUT_MINTS.includes(mint)) continue;

    // Evaluate in SOL for signals
    const quote = await bestQuoteToSol({ inMint: mint, atoms });
    if (!quote) {
      log('log', `no route ${mint}`);
      continue;
    }

    ensureBaseline(mint, quote.solOut);
    updatePeaks(mint, quote.solOut);

    const { changePct, trailOffPct, peak } = computeSignals(mint, quote.solOut);
    const c = pretty(changePct, 2);
    const p = pretty(peak, 6);
    const t = pretty(trailOffPct, 2);

    let sellPct = 0;
    let force = false;

    if (wantsForceExit(mint)) {
      sellPct = 100;
      force = true;
      log('log', `FORCE-EXIT ${mint} ${sellPct}%`);
    } else {
      sellPct = pickSellPortion({ changePct, trailOffPct });
      if (!sellPct) {
        const why = quote.impactPct > MAX_IMPACT_PCT ? ` skip(impact>${MAX_IMPACT_PCT}%)` : '';
        log('log', `hold ${mint} chg=${c}% peak=${p} trailOff=${t}%${why}`);
        continue;
      }
    }

    // exact atoms, no float math; the chunk finder will shrink further if needed
    const sellAtoms = (atoms * BigInt(Math.max(1, sellPct))) / 100n;
    const label = force ? 'force-exit try' : 'sell try';
    const res = await trySell({ mint, atoms: sellAtoms, decimals, label });

    if (!res.ok && force) {
      log('error', `force-exit error ${mint} ${res.reason || 'unknown'}`);
    }
  }
}

async function main() {
  while (true) {
    try {
      await loopOnce();
    } catch (e) {
      log('error', `loop error: ${e.message}`);
    }
    await new Promise(r => setTimeout(r, LOOP_MS));
  }
}

main().catch(e => {
  log('error', `fatal: ${e.message}`);
  process.exit(1);
});

/*
ENV tips:
- RPC_URL or RPC_URLS (comma-separated)  -> picks first
- WALLET_SECRET_KEY (JSON array) or WALLET_PRIVATE_KEY (base58)
- OUT_MINTS=So111...,EPjF...,Es9v...
- AUTOSELL_LOOP_MS=4000
- MAX_SLIPPAGE_BPS=300
- MAX_SELL_IMPACT_PCT=80
- TAKE_PROFIT_PCT=5
- TP1_PCT=50
- TP1_SELL_PCT=100
- TRAIL_START_PCT=10
- TRAIL_GIVEBACK_PCT=4
- SEED_BASELINE_DISCOUNT_PCT=40
- SELL_CHUNK_PCTS=100,75,50,25,10,5,2,1
- JUP_ALLOW_INTERMEDIATES=true   <-- IMPORTANT for pump tokens
- FORCE_EXIT=true|false
- FORCE_MINTS=HABtXy5P...,<others>
- PRIORITY_MODE=level|auto
- PRIORITY_LEVEL=veryHigh|high|medium
- PRIORITY_MAX_LAMPORTS=10000000
- PRIORITY_GLOBAL=false
*/
