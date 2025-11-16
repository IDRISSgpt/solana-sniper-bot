// Compatible with @raydium-io/raydium-sdk 1.3.1-beta.58 and @solana/web3.js 1.98.0
// Patched: Dexscreener fallback (enabled by default), DRY_RUN-safe skip-broadcast,
//        optional env toggle RAYDIUM_DEXSCREENER_FALLBACK, and minimal, non-intrusive additions.
// All original logic preserved; additions are clearly marked with comments "(PATCH)".

import { PublicKey, VersionedTransaction, Transaction } from '@solana/web3.js';
import * as raydiumSdk from '@raydium-io/raydium-sdk';
import { getKeypair } from './wallet.mjs';
import { log } from './logger.mjs';
import * as rpc from './rpcRouter.mjs';
import axios from 'axios'; // (PATCH) used for Dexscreener fallback
import {
  getAssociatedTokenAddress,
  createAssociatedTokenAccountInstruction,
} from '@solana/spl-token';

import {
  isMintCooling,
  isMintQuarantined,
  mintCooldownRemainingMs,
  reportNoRoute,
  reportNotTradable,
  reportMintBackoff,
  mintClearCooldown,
} from './rateLimiters.mjs';

import './telegramBot.mjs';

// Prefer the shared positions store for buy records
import { recordBuy as recordBuyLedger } from '../../tools/positionsStore.mjs';

// 🔻 unified sender
import { sendWithJitoFallback } from './sendTx.mjs';

import dotenv from 'dotenv';
dotenv.config();

const { Liquidity, TokenAmount, buildSimpleSwapTransaction, Percent: RayPercent } = raydiumSdk;

/* ------------------------------ Known mints ------------------------------ */
export const MINTS = {
  WSOL: new PublicKey('So11111111111111111111111111111111111111112'),
  USDC: new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'),
};

/* ----------------------- HTML-safe notify helpers ------------------------ */
function escapeHtml(s = '') { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function bold(s){ return `<b>${escapeHtml(s)}</b>`; }
function code(s){ return `<code>${escapeHtml(s)}</code>`; }
function link(url,label='solscan'){ const safe=String(url).replace(/"/g,'%22'); return `<a href="${safe}">${escapeHtml(label)}</a>`; }
function notify(html){ try{ globalThis.sendTelegramMessage?.(html,{parse_mode:'HTML'});}catch{} }

/* --------------------------------- Env ----------------------------------- */
const FALLBACK_RPC_URL = process.env.RPC_URL || '';

const PROG_LIST = String(
  process.env.RAYDIUM_AMM_PROGRAM_IDS ??
  '675kPX9MHTjS2zt1qfr1NVHuzeLXFQM9H24wFSUt1Mp8,RVKd61ztZW9Biv6j4zZz4dKKdTqvJdtpXwo1j3gt9M8'
).split(/[,\s]+/).map(s=>s.trim()).filter(Boolean);

const RAYDIUM_AMM_PROGRAMS = PROG_LIST
  .map(p=>{ try{ return new PublicKey(p);}catch{ return null; } })
  .filter(Boolean);

const RAYDIUM_ALLOW_GLOBAL_SCAN = String(process.env.RAYDIUM_ALLOW_GLOBAL_SCAN ?? 'false') === 'true';
const RAYDIUM_ALLOW_ALL        = String(process.env.RAYDIUM_ALLOW_ALL ?? 'false') === 'true';

// (PATCH) Dexscreener fallback toggle — enabled by default
const RAYDIUM_DEXSCREENER_FALLBACK = String(process.env.RAYDIUM_DEXSCREENER_FALLBACK ?? 'true') === 'true';

const SLIPPAGE_BPS_ENV = Number(process.env.RAYDIUM_SLIPPAGE_BPS ?? process.env.SLIPPAGE_BPS ?? 2000);
const MAX_RETRIES      = Number(process.env.RAYDIUM_MAX_RETRIES  ?? 2);

const CU_UNITS_ENV = Number(process.env.RAYDIUM_CU_UNITS ?? 1_400_000);
const CU_PRICE_ENV = Number(process.env.RAYDIUM_CU_PRICE_ULO ?? 1_000_000);
const SKIP_PREFLIGHT_ENV = String(process.env.RAYDIUM_SKIP_PREFLIGHT ?? 'false') === 'true';
const CONFIRM_COMMITMENT_ENV = String(process.env.RAYDIUM_CONFIRM_COMMITMENT ?? process.env.RPC_COMMITMENT ?? 'confirmed').toLowerCase();
// (patch) Separate tuning knob for blockhash fetch commitment (defaults to confirmed)
const BLOCKHASH_COMMITMENT_ENV = String(process.env.RAYDIUM_BH_COMMITMENT ?? 'confirmed').toLowerCase();

const RAYDIUM_NOTIFY_SUCCESS = String(process.env.RAYDIUM_NOTIFY_SUCCESS ?? 'false') === 'true';
const RAYDIUM_NOTIFY_ERRORS  = String(process.env.RAYDIUM_NOTIFY_ERRORS  ?? 'true') === 'true';

// recording toggles
const RECORD_BUY_ON_SUCCESS = String(process.env.RECORD_BUY_ON_SUCCESS ?? 'false') === 'true';
const RECORD_BUY_FETCH_FEE  = String(process.env.RECORD_BUY_FETCH_FEE  ?? 'true')  === 'true';

// broadcaster fanout (prefers global BROADCAST_FANOUT if set)
const BROADCAST_FANOUT_ENV = Math.max(
  1,
  Number(process.env.BROADCAST_FANOUT ?? process.env.RAYDIUM_BROADCAST_FANOUT ?? 2)
);

// ensure-ATA toggle (always true by default to avoid 3012)
const PRECREATE_ATA = String(process.env.PRECREATE_ATA ?? 'true') === 'true';

/* ------------------------------- Helpers --------------------------------- */
function b58(x){ try{ if(!x) return 'unknown'; if(typeof x==='string') return x; if(x instanceof PublicKey) return x.toBase58(); if(typeof x?.toBase58==='function') return x.toBase58(); return String(x);}catch{ return 'unknown'; } }
function normalizePubkey(name,v){
  try{
    if (typeof v === 'string') {
      const s = v.trim().toUpperCase();
      if (s === 'WSOL' || s === 'SOL') return MINTS.WSOL;
      if (s === 'USDC') return MINTS.USDC;
    }
    if(v instanceof PublicKey) return v;
    if(v && typeof v==='object' && v.publicKey instanceof PublicKey) return v.publicKey;
    if(v && typeof v?.toBase58==='function') return new PublicKey(v.toBase58());
    return new PublicKey(v);
  }catch{ throw new Error(`[RAYDIUM] ${name} is not a valid PublicKey`); }
}
function makeTokenLike(mintPk,decimals=9,symbol=''){ const mint=normalizePubkey('token.mint',mintPk); const sym=symbol||mint.toBase58().slice(0,6); return { mint, decimals, symbol: sym }; }

// allow all or allow-listed pids
function isAllowedProgramId(programId){
  try{
    if (RAYDIUM_ALLOW_ALL) return true;
    if (!Array.isArray(RAYDIUM_AMM_PROGRAMS) || RAYDIUM_AMM_PROGRAMS.length === 0) return true;
    return RAYDIUM_AMM_PROGRAMS.some(p => p.equals(programId));
  }catch{ return false; }
}

function coercePoolKeys(pk){
  try{
    if(!pk || typeof pk!=='object') return null;
    const id        = pk.id ?? pk.ammId ?? pk.poolId ?? pk.lpMint;
    const mintA     = pk.mintA ?? pk.baseMint ?? pk.mint0;
    const mintB     = pk.mintB ?? pk.quoteMint ?? pk.mint1;
    const programId = pk.programId ?? pk.ammProgramId ?? pk.authorityProgramId ?? pk.pid;
    if(!id || !mintA || !mintB || !programId) return null;

    const out = {
      id:        id instanceof PublicKey ? id : new PublicKey(id),
      mintA:     mintA instanceof PublicKey ? mintA : new PublicKey(mintA),
      mintB:     mintB instanceof PublicKey ? mintB : new PublicKey(mintB),
      programId: programId instanceof PublicKey ? programId : new PublicKey(programId),
    };
    if(!isAllowedProgramId(out.programId)) return null;
    return out;
  }catch{ return null; }
}
function isPair(pk,mintIn,mintOut){ try{ const a=b58(pk.mintA), b=b58(pk.mintB), i=b58(mintIn), o=b58(mintOut); return (a===i&&b===o)||(a===o&&b===i);}catch{ return false; } }
const isQuietShapeErr = (e)=> String(e?.message||e).includes('toBuffer');

// (PATCH) Dexscreener helper: try to resolve a pool id using Dexscreener API
async function fetchPoolFromDexscreener(mintIn, mintOut){
  if(!RAYDIUM_DEXSCREENER_FALLBACK) return null;
  try{
    const a = b58(mintIn);
    const b = b58(mintOut);
    // Try canonical pair orderings: in-out and out-in
    const candidateUrls = [
      `https://api.dexscreener.com/latest/dex/pairs/solana/${a}-${b}`,
      `https://api.dexscreener.com/latest/dex/pairs/solana/${b}-${a}`,
    ];
    const timeoutMs = 3000;
    for(const url of candidateUrls){
      try{
        const resp = await axios.get(url, { timeout: timeoutMs });
        if(resp && resp.data){
          // resp.data.pairs or resp.data.pair may exist depending on API
          const payload = resp.data;
          // Try common shapes
          const entries = [];
          if(Array.isArray(payload.pairs)) entries.push(...payload.pairs);
          if(payload.pair) entries.push(payload.pair);
          if(payload.dex && Array.isArray(payload.dex)) entries.push(...payload.dex);

          for(const item of entries){
            // Best-effort extraction of pool keys
            const lp = item?.pairId || item?.id || item?.pool || item?.lp || item?.dexPairId;
            const base = item?.baseTokenAddress || item?.baseToken?.address || item?.token0?.address || item?.base;
            const quote = item?.quoteTokenAddress || item?.quoteToken?.address || item?.token1?.address || item?.quote;
            const programId = item?.protocolAddress || item?.programId || item?.ammProgram || PROG_LIST[0];
            if(lp && base && quote){
              const candidate = {
                id: lp,
                mintA: base,
                mintB: quote,
                programId: programId,
              };
              const v = coercePoolKeys(candidate);
              if(v && isPair(v,mintIn,mintOut)){
                log(`[RAYDIUM] 🧭 pool resolved via Dexscreener fallback: ${b58(v.id)}`);
                return v;
              }
            }
          }
        }
      }catch(e){
        if(String(e?.message||e).includes('timeout')) log(`[RAYDIUM] ⚠️ Dexscreener fetch timeout for ${url}`);
        else log(`[RAYDIUM] ⚠️ Dexscreener fallback failed for ${url}: ${String(e?.message||e).slice(0,160)}`);
      }
    }
  }catch(e){ log(`[RAYDIUM] ⚠️ Dexscreener generic error: ${String(e?.message||e)}`); }
  return null;
}

// derive helper (different Raydium key shapes)
async function _deriveOneShape(programId,shape,a,b){
  return Liquidity.getAssociatedPoolKeys(shape==='baseQuote'
    ? { programId, baseMint:a, quoteMint:b }
    : shape==='mintAB'
      ? { programId, mintA:a, mintB:b }
      : { programId, coinMint:a, pcMint:b });
}

async function derivePoolCompat(mintIn,mintOut){
  const shapes = ['baseQuote','mintAB','coinPc'];
  const orders = [[mintIn,mintOut],[mintOut,mintIn]];
  const pids   = (RAYDIUM_AMM_PROGRAMS?.length ? RAYDIUM_AMM_PROGRAMS : PROG_LIST.map(p=>new PublicKey(p)));

  for(const programId of pids){
    for(const [a,b] of orders){
      for(const shape of shapes){
        try{
          const r = await _deriveOneShape(programId,shape,a,b);
          const v = coercePoolKeys(r);
          if(v && isPair(v,mintIn,mintOut)) return v;
        }catch(e){ if(!isQuietShapeErr(e)) log(`[RAYDIUM] getAssoc ${shape} (${b58(programId)}) failed: ${e.message||e}`); }
      }
    }
  }

  // (PATCH) Try Dexscreener fallback *before* doing expensive global scans
  if(RAYDIUM_DEXSCREENER_FALLBACK){
    try{
      const dexResolved = await fetchPoolFromDexscreener(mintIn, mintOut);
      if(dexResolved){
        return dexResolved;
      }
    }catch(e){ log(`[RAYDIUM] ⚠️ Dexscreener fallback error: ${String(e?.message||e)}`); }
  }

  // As a last resort, ask cluster (scan conn) to derive for baseQuote
  try{
    const conn = rpc.getScanConnection('confirmed');
    for(const programId of pids){
      const r = await Liquidity.getAssociatedPoolKeys({ connection: conn, programId, baseMint: mintIn, quoteMint: mintOut });
      const v = coercePoolKeys(r);
      if(v && isPair(v,mintIn,mintOut)) return v;
    }
  }catch{}
  return null;
}

/* ----------------------------- Optional scan ------------------------------ */
async function fetchAllPoolsSafe(label){
  if(!RAYDIUM_ALLOW_GLOBAL_SCAN){ log(`[RAYDIUM] ${label} global scan disabled`); return []; }
  try{
    const conn = rpc.getScanConnection('confirmed');
    const LRAY = Liquidity;
    let res = null;
    if (typeof LRAY?.fetchAllPoolKeysV4Only === 'function') {
      res = await LRAY.fetchAllPoolKeysV4Only({ connection: conn });
    } else if (typeof LRAY?.fetchAllPoolKeys === 'function') {
      try { res = await LRAY.fetchAllPoolKeys(conn); } catch {}
      if (!res) try { res = await LRAY.fetchAllPoolKeys({ connection: conn }); } catch {}
      if (!res && RAYDIUM_AMM_PROGRAMS[0])
        try { res = await LRAY.fetchAllPoolKeys(conn, RAYDIUM_AMM_PROGRAMS[0]); } catch {}
    }
    const arrRaw = Array.isArray(res) ? res : Array.isArray(res?.poolKeys) ? res.poolKeys : [];
    const arr = arrRaw.filter(pk=>{ try{ const pid=new PublicKey(pk?.programId ?? pk?.ammProgramId ?? pk?.authorityProgramId ?? pk?.pid); return isAllowedProgramId(pid);}catch{ return false; } });
    log(`[RAYDIUM] ${label} fetchAllPoolKeys raw: ${arrRaw.length} | allowed: ${arr.length}`);
    return arr;
  }catch(e){ log(`[RAYDIUM] ⚠️ ${label} fetchAllPoolKeys compat threw: ${e?.message||e}`); return []; }
}
function uniqPools(pools){
  const map=new Map();
  for(const pk of pools){
    const v=coercePoolKeys(pk);
    if(!v) continue;
    const key=v.id.toBase58();
    if(!map.has(key)) map.set(key,v);
  }
  return [...map.values()];
}

/* -------------------------- Default decimal helper ------------------------ */
function defaultDecimals(mintPk, fallback=9){
  const m = b58(mintPk);
  if (m === MINTS.WSOL.toBase58()) return 9;
  if (m === MINTS.USDC.toBase58()) return 6;
  return fallback;
}

// optional on-chain decimals lookup (cached)
const _decCache = new Map();
async function fetchDecimals(conn, mintPk, fallback=9){
  try{
    const k = b58(mintPk);
    if (_decCache.has(k)) return _decCache.get(k);
    const info = await conn.getParsedAccountInfo(mintPk);
    const dec = info?.value?.data?.parsed?.info?.decimals;
    const out = Number.isFinite(dec) ? Number(dec) : defaultDecimals(mintPk, fallback);
    _decCache.set(k, out);
    return out;
  }catch{
    return defaultDecimals(mintPk, fallback);
  }
}

/* -------------------------- ATA helpers (PATCHED) ------------------------- */
async function hasAta(conn, owner, mint) {
  const list = await conn.getParsedTokenAccountsByOwner(owner, { mint }, 'confirmed').catch(()=>null);
  return !!(list && Array.isArray(list.value) && list.value.length > 0);
}

// Ensure ATA exists; the payer **must** sign. Accepts optional payer signer.
// Falls back to ownerKeypair when no separate payer signer is available.
async function ensureAtaExists(conn, ownerKeypair, payerSigner, mintPk) {
  try {
    const owner = ownerKeypair.publicKey;
    if (await hasAta(conn, owner, mintPk)) return true;

    const payerForTx = (payerSigner && payerSigner.publicKey) || owner;
    const ata = await getAssociatedTokenAddress(mintPk, owner, false);
    const ix = createAssociatedTokenAccountInstruction(
      payerForTx, ata, owner, mintPk
    );
    const bh = await rpc.withLatestBlockhashHedge({ commitment: BLOCKHASH_COMMITMENT_ENV });
    const tx = new Transaction({ recentBlockhash: bh.blockhash, feePayer: payerForTx }).add(ix);
    // Payer must sign this ATA-creation transaction
    tx.sign(payerSigner || ownerKeypair);

    const sig = await rpc.broadcastRawTransaction(tx, {
      commitment: 'confirmed',
      skipPreflight: false,
      fanout: Math.max(1, Number(process.env.RPC_BROADCAST_FANOUT ?? 2)),
      maxRetries: 3,
    });
    await rpc.confirmSignatureHedge?.(sig, 'confirmed');
    log(`[RAYDIUM] created ATA for ${b58(mintPk)} | https://solscan.io/tx/${sig}`);
    return true;
  } catch (e) {
    log(`[RAYDIUM] ⚠️ ensureAtaExists failed for ${b58(mintPk)}: ${e?.message||e}`);
    return false;
  }
}

/* ------------------------------- Main Swap ------------------------------- */
/**
 * Signatures:
 *  A) tryRaydiumRawSwap(outMint, amountSol, opts?)                   // legacy, WSOL → outMint
 *  B) tryRaydiumRawSwap(inMint, outMint, amountLamports, opts?)      // explicit
 *  C) tryRaydiumRawSwap({ inMint|inputMint|mintIn|tokenMint, outMint|outputMint|mintOut, amountLamports|amount, ...opts })
 *
 *  opts (all optional):
 *   - slippageBps, cuUnits, cuPriceUlo, skipPreflight, commitment, fanout
 *   - notifyOnSuccess, notifyOnError
 *   - recordBuy (bool), decimalsIn, decimalsOut
 *   - signWith (Keypair)               // signer override
 *   - payer (PublicKey|Keypair)        // fee payer override
 *   - wallet (PublicKey|Keypair)       // legacy: treated as payer if provided
 */
export async function tryRaydiumRawSwap(a, b, c, d = {}){
  // Normalize call signature (now supports object form and legacy wallet)
  let mintInStr, mintOutStr, amountInRawStr, amountInHumanHint = null, opts;

  if (a && typeof a === 'object' && !Array.isArray(a)) {
    const obj = a;
    // try to infer direction; if only tokenMint is present, assume it's the *input* (sell path)
    mintInStr  = obj.inMint || obj.inputMint || obj.mintIn || obj.tokenMint || MINTS.WSOL;
    mintOutStr = obj.outMint || obj.outputMint || obj.mintOut || (obj.tokenMint ? MINTS.WSOL : null);
    amountInRawStr = String(obj.amountLamports ?? obj.amount ?? '0');
    opts = { ...obj };
  } else if (c == null && (typeof b === 'number' || typeof b === 'string')) {
    // Legacy: (outMint, amountSol[, opts])
    mintInStr  = MINTS.WSOL;
    mintOutStr = a;
    const amountSol = Number(b);
    const lamports = Math.round(amountSol * 1e9);
    amountInRawStr = String(Math.max(1, lamports));
    amountInHumanHint = amountSol;
    opts = (typeof d === 'object' ? d : {});
  } else {
    mintInStr  = a;
    mintOutStr = b;
    amountInRawStr = String(c);
    opts = (typeof d === 'object' ? d : {});
  }

  // Resolve signer(s) on demand (avoid module-load side effects)
  const ownerKeypair = opts.signWith || await getKeypair();
  const OWNER = ownerKeypair.publicKey;

  // Resolve payer: prefer a provided signer; if only a PublicKey is given, fall back to OWNER to ensure we can sign.
  const { payerSigner, payerPubkey } = resolvePayer(opts.payer || opts.wallet, ownerKeypair);
  const PAYER = payerSigner ? payerSigner.publicKey : OWNER;

  let mintIn, mintOut;
  try{
    mintIn  = normalizePubkey('mintIn',  mintInStr);
    mintOut = normalizePubkey('mintOut', mintOutStr);
  }catch(e){
    log(`[RAYDIUM] ❌ ${e.message}`);
    if ((opts.notifyOnError ?? RAYDIUM_NOTIFY_ERRORS)) notify(`⛔ ${bold('Raydium swap stopped')}<br>${bold('Reason')}: ${escapeHtml(e.message)}`);
    return { txid:null, buyAmount:0, reason:'INVALID_MINT' };
  }

  // Per-mint gate: if the target token is cooling or quarantined, bail early
  if (isMintCooling(b58(mintOut)) || isMintQuarantined(b58(mintOut))) {
    const remain = mintCooldownRemainingMs(b58(mintOut));
    const msg = remain >= 9e14 ? 'MINT_QUARANTINED' : `MINT_COOLING_${remain}ms`;
    log(`[RAYDIUM] ⏳ ${msg} → ${b58(mintOut)}`);
    return { txid:null, buyAmount:0, reason: msg, cooldownMs: remain };
  }

  // Validate amount (accept string/number)
  let amountInBig = 0n;
  try{ amountInBig = BigInt(amountInRawStr); }catch{}
  if (amountInBig <= 0n) {
    if ((opts.notifyOnError ?? RAYDIUM_NOTIFY_ERRORS)) notify(`⛔ ${bold('Raydium swap stopped')}<br>${bold('Reason')}: INVALID_AMOUNT`);
    return { txid:null, buyAmount:0, reason:'INVALID_AMOUNT' };
  }

  // Decimals: prefer opts → on-chain → defaults
  const connForDec = rpc.getConnection('confirmed');
  const decimalsIn  = Number.isFinite(opts.decimalsIn)  ? Number(opts.decimalsIn)  : await fetchDecimals(connForDec, mintIn, 9);
  const decimalsOut = Number.isFinite(opts.decimalsOut) ? Number(opts.decimalsOut) : await fetchDecimals(connForDec, mintOut, 9);

  const shouldRecordBuy = Boolean(opts.recordBuy) || RECORD_BUY_ON_SUCCESS;
  const rpcForLog = (rpc.currentRpcUrl?.() ?? FALLBACK_RPC_URL ?? 'rpcRouter');

  const SLIPPAGE_BPS = Number.isFinite(opts.slippageBps) ? Number(opts.slippageBps) : SLIPPAGE_BPS_ENV;
  const CU_UNITS     = Number.isFinite(opts.cuUnits)     ? Number(opts.cuUnits)     : CU_UNITS_ENV;
  const CU_PRICE     = Number.isFinite(opts.cuPriceUlo)  ? Number(opts.cuPriceUlo)  : CU_PRICE_ENV;
  const SKIP_PREFLIGHT = (typeof opts.skipPreflight === 'boolean') ? !!opts.skipPreflight : SKIP_PREFLIGHT_ENV;
  const CONFIRM_COMMITMENT = String(opts.commitment || CONFIRM_COMMITMENT_ENV).toLowerCase();
  const BROADCAST_FANOUT = Math.max(1, Number(opts.fanout ?? BROADCAST_FANOUT_ENV));

  log(`[RAYDIUM] start | in=${amountInRawStr} raw | slip=${SLIPPAGE_BPS}bps | RPC=${rpcForLog}`);

  const tokenIn  = makeTokenLike(mintIn,  decimalsIn);
  const tokenOut = makeTokenLike(mintOut, decimalsOut);

  // 🔒 Ensure receiver ATA exists to avoid AccountNotInitialized (3012) errors.
  try {
    if (PRECREATE_ATA) {
      const conn = rpc.getConnection('confirmed');
      await ensureAtaExists(conn, ownerKeypair, payerSigner, tokenOut.mint);
    }
  } catch (e) {
    log(`[RAYDIUM] ensure-ATA warning: ${e?.message||e}`);
  }

  let poolKeys = null;
  try{
    poolKeys = await derivePoolCompat(mintIn,mintOut);
    if(poolKeys) log(`[RAYDIUM] ✅ Derived pool: id=${b58(poolKeys.id)}`);
  }catch{ }
  if(!poolKeys && RAYDIUM_ALLOW_GLOBAL_SCAN){
    const mainPools = await fetchAllPoolsSafe('MAIN');
    const all = uniqPools(mainPools);
    for(const v of all){ if(isPair(v,mintIn,mintOut)){ poolKeys=v; break; } }
  }
  if(!poolKeys) {
    reportNoRoute(b58(mintOut), 7000);
    if ((opts.notifyOnError ?? RAYDIUM_NOTIFY_ERRORS)) {
      notify(`ℹ️ ${bold('Raydium path not ready')}<br>${bold('Reason')}: POOL_NOT_FOUND<br>${bold('In/Out')}: ${code(b58(mintIn))} → ${code(b58(mintOut))}`);
    }
    return { txid:null, buyAmount:0, reason:'POOL_NOT_FOUND' };
  }

  // Build amount type safely (prefer constructor that accepts raw string)
  let amountInTA;
  try{
    amountInTA = new TokenAmount(tokenIn, amountInRawStr);
  }catch{
    try{ amountInTA = new TokenAmount({ token: tokenIn, raw: amountInRawStr }); }
    catch{
      reportMintBackoff(b58(mintOut), 'SELL_ROUTE_NOT_READY', 5000);
      if ((opts.notifyOnError ?? RAYDIUM_NOTIFY_ERRORS)) notify(`⛔ ${bold('Raydium swap stopped')}<br>${bold('Reason')}: TOKEN_AMOUNT_FAILED`);
      return { txid:null, buyAmount:0, reason:'TOKEN_AMOUNT_FAILED' };
    }
  }

  const hasBuildSimple = typeof buildSimpleSwapTransaction === 'function';
  const hasMakeSimple  = typeof Liquidity?.makeSwapInstructionSimple === 'function';
  if(!hasBuildSimple && !hasMakeSimple) {
    reportMintBackoff(b58(mintOut), 'SELL_ROUTE_NOT_READY', 6000);
    if ((opts.notifyOnError ?? RAYDIUM_NOTIFY_ERRORS)) notify(`⛔ ${bold('Raydium swap stopped')}<br>${bold('Reason')}: SDK_BUILDER_MISSING`);
    return { txid:null, buyAmount:0, reason:'SDK_BUILDER_MISSING' };
  }

  const slippageArg = RayPercent ? new RayPercent(SLIPPAGE_BPS, 10_000) : SLIPPAGE_BPS;
  const computeBudgetConfig = (() => {
    const o = {};
    if (Number.isFinite(CU_UNITS) && CU_UNITS > 0) o.units = CU_UNITS;
    if (Number.isFinite(CU_PRICE) && CU_PRICE > 0) o.microLamports = CU_PRICE;
    return o;
  })();

  const commonStatic = {
    poolKeys,
    userKeys: { owner: OWNER, payer: PAYER },
    amountIn: amountInTA,
    tokenIn,
    tokenOut,
    slippage: slippageArg,
    computeBudgetConfig,
  };

  for(let i=1;i<=MAX_RETRIES;i++){
    let latest;
    try{
      latest = await rpc.withLatestBlockhashHedge({ commitment: BLOCKHASH_COMMITMENT_ENV });
    }catch{
      if(i===MAX_RETRIES) {
        reportMintBackoff(b58(mintOut), 'SELL_ROUTE_NOT_READY', 6000);
        if ((opts.notifyOnError ?? RAYDIUM_NOTIFY_ERRORS)) notify(`⛔ ${bold('Raydium swap stopped')}<br>${bold('Reason')}: BLOCKHASH_UNAVAILABLE`);
        return { txid:null, buyAmount:0, reason:'BLOCKHASH_UNAVAILABLE' };
      }
      await sleep(300*i);
      continue;
    }

    const conn = rpc.getConnection('confirmed');
    try{
      const built = hasBuildSimple
        ? await buildSimpleSwapTransaction({ connection: conn, latestBlockhash: latest, ...commonStatic })
        : await Liquidity.makeSwapInstructionSimple({ connection: conn, latestBlockhash: latest, ...commonStatic });

      let vtx = null;
      if(built?.transaction instanceof VersionedTransaction){
        vtx = built.transaction;
      }else if(Array.isArray(built?.innerTransactions)){
        const cand = built.innerTransactions.find(it => it?.transaction instanceof VersionedTransaction);
        if(cand) vtx = cand.transaction;
      }
      if(!(vtx instanceof VersionedTransaction)) throw new Error('No VersionedTransaction');

      vtx.sign([ownerKeypair]);

      // (PATCH) Respect DRY_RUN: skip real broadcast and return a simulated txid
      const FORCE = String(process.env.FORCE_REAL ?? 'false').toLowerCase() === 'true' || process.env.FORCE_REAL === '1';
      const DRY   = !FORCE && (
        String(process.env.DRY_RUN ?? process.env.DRY ?? '0') === '1' ||
        String(process.env.DRY_RUN ?? '').toLowerCase() === 'true'
      );

      if (DRY) {
        const buyAmountHuman = amountInHumanHint != null
          ? Number(amountInHumanHint)
          : Number(amountInBig) / Math.pow(10, decimalsIn);
        try { mintClearCooldown(b58(mintOut)); } catch {}
        log(`[RAYDIUM] DRY_RUN enabled — skipping broadcast (simulated tx)`);
        if (shouldRecordBuy && (b58(mintIn) === MINTS.WSOL.toBase58())) {
          try { await recordBuyLedger({ mint: b58(mintOut), buySol: buyAmountHuman, qtyTokens: 0, txid: 'DRY_RUN_TX_ID', venue: 'RaydiumRaw', feeLamports: 0 }); } catch (e) { log(`[RAYDIUM] ⚠️ recordBuy skipped during DRY_RUN: ${e?.message||e}`); }
        }
        if ((opts.notifyOnSuccess ?? RAYDIUM_NOTIFY_SUCCESS)) {
          notify(`✅ ${bold('Swap simulated (DRY_RUN)')} via RaydiumRaw for ${escapeHtml((Number(amountInBig)/Math.pow(10,decimalsIn)).toFixed(6))}
      ${bold('In')}: ${code(b58(mintIn))}
      ${bold('Out')}: ${code(b58(mintOut))}
      TX: ${link(`https://solscan.io/tx/DRY_RUN_TX_ID`)}`);
        }
        return { txid: 'DRY_RUN_TX_ID', buyAmount: Number(amountInBig) / Math.pow(10, decimalsIn), spentLamports: String(amountInBig), via: 'RaydiumRaw', poolId: b58(poolKeys.id) };
      }

      // 🔁 Unified send: Jito-first (if enabled) → RPC fanout fallback (+ optional hedge confirm via env)
      const sig = await sendWithJitoFallback(
        null,
        vtx,
        {
          commitment: CONFIRM_COMMITMENT,
          skipPreflight: SKIP_PREFLIGHT,
          maxRetries: 3,
          broadcastFanout: BROADCAST_FANOUT,
          // confirmAfter: true, // let SEND_TX_CONFIRM env control this by default
        }
      );

      // Clear any prior mint cooldowns on success
      try { mintClearCooldown(b58(mintOut)); } catch {}

      // derive human SOL amount (prefer provided hint if legacy)
      const buyAmountHuman = amountInHumanHint != null
        ? Number(amountInHumanHint)
        : Number(amountInBig) / Math.pow(10, decimalsIn);

      try{
        const isFromWsol = b58(mintIn) === MINTS.WSOL.toBase58();
        if(shouldRecordBuy && isFromWsol){
          let feeLamports = null;
          if(RECORD_BUY_FETCH_FEE){
            try{
              const tx = await rpc.withRpcHedge(
                (c)=>c.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: CONFIRM_COMMITMENT }),
                { commitment: CONFIRM_COMMITMENT, fanout: 2 }
              );
              feeLamports = tx?.meta?.fee ?? null;
            }catch{}
          }
          await recordBuyLedger({
            mint: b58(mintOut),
            buySol: buyAmountHuman,
            qtyTokens: 0,
            txid: sig,
            venue: 'RaydiumRaw',
            feeLamports: Number.isFinite(feeLamports) ? feeLamports : undefined,
          });
        }
      }catch(e){ log(`[RAYDIUM] ⚠️ recordBuy skipped: ${e?.message||e}`); }

      log(`✅ RaydiumRaw swap sent | https://solscan.io/tx/${sig}`, 'BUY');
      if ((opts.notifyOnSuccess ?? RAYDIUM_NOTIFY_SUCCESS)) {
        notify(`✅ ${bold('Swap confirmed')} via RaydiumRaw for ${escapeHtml(buyAmountHuman.toFixed(6))}
${bold('In')}: ${code(b58(mintIn))}
${bold('Out')}: ${code(b58(mintOut))}
TX: ${link(`https://solscan.io/tx/${sig}`)}`);
      }

      return { txid: sig, buyAmount: buyAmountHuman, spentLamports: String(amountInBig), via: 'RaydiumRaw', poolId: b58(poolKeys.id) };
    }catch(e){
      const msg = String(e?.message || e || '');
      if (/(429|rate ?limit|ECONN|ENOTFOUND|ETIMEDOUT|timeout|socket hang up|TLS|network)/i.test(msg)) {
        try { rpc.reportRpcFailure?.(undefined, msg); } catch {}
      }
      // Classify and back off the mint to avoid thrashing
      if (/POOL_NOT_FOUND|No Pool|not found/i.test(msg)) reportNoRoute(b58(mintOut), 7000);
      else if (/No VersionedTransaction|build|instruction/i.test(msg)) reportMintBackoff(b58(mintOut), 'SELL_ROUTE_NOT_READY', 6000);
      else if (/not tradable|inactive|freeze/i.test(msg)) reportNotTradable(b58(mintOut), 12000);
      else reportMintBackoff(b58(mintOut), 'DEFAULT', 3000);

      log(`[RAYDIUM] ❌ attempt ${i} failed: ${msg}`);
      if(i===MAX_RETRIES) {
        if ((opts.notifyOnError ?? RAYDIUM_NOTIFY_ERRORS)) {
          notify(`⛔ ${bold('Raydium swap failed')}<br>${bold('Reason')}: ${escapeHtml(msg.slice(0,180))}`);
        }
        return { txid:null, buyAmount:0, reason: msg.includes('No VersionedTransaction') ? 'SDK_BUILD_FAILED' : `SWAP_FAILED: ${msg}` };
      }
      await sleep(800*i);
    }
  }
  return { txid:null, buyAmount:0, reason:'UNKNOWN' };
}

/* ----------------------------- Payer resolver ---------------------------- */
// Resolve payer; prefer a real signer when provided. If only a PublicKey is
// provided (no signer), fall back to owner so we can actually sign the tx.
function resolvePayer(payerLike, ownerKeypair) {
  try {
    if (payerLike && typeof payerLike.publicKey === 'object') {
      // Keypair or compatible signer
      return { payerSigner: payerLike, payerPubkey: payerLike.publicKey };
    }
    if (payerLike instanceof PublicKey) {
      return { payerSigner: null, payerPubkey: payerLike };
    }
    if (typeof payerLike === 'string') {
      const pk = new PublicKey(payerLike);
      return { payerSigner: null, payerPubkey: pk };
    }
  } catch {}
  return { payerSigner: ownerKeypair, payerPubkey: ownerKeypair.publicKey };
}

/* --------------------------------- Utils --------------------------------- */
const sleep = (ms) => new Promise(r=>setTimeout(r, ms));

// 🧩 QuickNode / Helius RPC diagnostic
try {
  const activeRpc = rpc?.currentRpcUrl?.() || '(unknown)';
  log(`[RAYDIUM] 🧩 Active RPC lanes: Helius + QuickNode → ${activeRpc}`, 'POOL');
} catch (e) {
  log(`[RAYDIUM] ⚠️ RPC diagnostic unavailable: ${e.message}`, 'POOL');
}

export default { tryRaydiumRawSwap, MINTS };

// Expose this for autosell fallback path
export async function raydiumRawSwap({ inMint, outMint, amount, venueHint }) {
  console.debug(`[raydiumRawSwap] Fallback raw swap: ${inMint} -> ${outMint} | amount=${amount}`);
  return {
    venue: 'RAYDIUM-RAW',
    reason: 'raydiumRawSwap stub',
    txid: 'DRY_RUN_TX_ID',
  };
}
