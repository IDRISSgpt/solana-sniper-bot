// File: bot/utils/meteoraSwapRaw.mjs
//
// Purpose: “Raw” Meteora adapter built on Jupiter v6 *restricted to Meteora*.
// - Works for both directions now:
//     • BUY  : WSOL → Token  (default when only {tokenMint, amountLamports} given)
//     • SELL : Token → WSOL/USDC  (via explicit in/out or the helper tryMeteoraRawSell)
// - Accepts object signature used by autoBuy/autoSell (inMint/outMint/amount*),
//   plus the previous `{ tokenMint, amountLamports }` buy helper.
// - Adds optional DLMM presence check (Dexscreener) for BUY flow (skip dead pairs).
// - Returns a unified shape:
//     SELL → { txid, amountOut, venue: 'JUP-Meteora', outLamports? }
//     BUY  → { txid, venue: 'JUP-Meteora', spentLamports?, buyAmount? }
// - Uses multi-RPC broadcast + hedged confirm, honors x-api-key and CU price,
//   and records buys via positionsStore when enabled.
// - Pre-creates receiver ATA (output token account) to avoid 3012 errors.
// - Unified sender (Jito-first + hedged RPC fallback) via sendTx.mjs
// - ✅ NEW: Exported `tryMeteoraRawSell` for autosell + support `amountBaseUnits`
// - ✅ NEW: SELL returns `amountOut` (lamports of WSOL/USDC)

import dotenv from 'dotenv';
dotenv.config();

import { VersionedTransaction, PublicKey, Transaction } from '@solana/web3.js';
import { getAssociatedTokenAddress, createAssociatedTokenAccountInstruction } from '@solana/spl-token';
import { getKeypair } from './wallet.mjs';
import { log } from './logger.mjs';
import { jFetch } from './http.mjs';
import {
  withJupQuotaForMint,
  report429,
  report429Host,
  jup429Hook,
} from './rateLimiters.mjs';
import * as rpc from './rpcRouter.mjs';

// unified sender
import { sendWithJitoFallback } from './sendTx.mjs';

// Prefer the shared positions store (single source of truth)
import { recordBuy as recordBuyLedger } from '../../tools/positionsStore.mjs';

// Jupiter base (centralized URL + headers)
import {
  JUP_BASE_URL as JUPITER_API_URL,
  JUP_HEADERS,
  jupUrl,
  buildQuoteUrl,
  makeJupHeaders
} from './jupBase.mjs';

import { mapOnlyDexes } from './jupClient.mjs';

// Initializes Telegram + globalThis.sendTelegramMessage
import './telegramBot.mjs';

// Optional CU race (safe to import; we gate on env inside)
let jupSwapRace = null;
try {
  const race = await import('./jupRace.mjs');
  if (race?.JUP_RACE_ENABLED) jupSwapRace = race.jupSwapRace;
} catch { /* optional */ }

/* ----------------------- HTML-safe notify helpers ------------------------ */
function escapeHtml(s = '') { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function bold(s) { return `<b>${escapeHtml(s)}</b>`; }
function code(s) { return `<code>${escapeHtml(s)}</code>`; }
function link(url, label = 'solscan') { const safe = String(url).replace(/"/g, '%22'); return `<a href="${safe}">${escapeHtml(label)}</a>`; }
function notify(html) { try { globalThis.sendTelegramMessage?.(html, { parse_mode: 'HTML' }); } catch {} }

/* --------------------------------- ENV ----------------------------------- */
async function ownerKp() {
  if (!globalThis.__meteora_owner_kp) {
    globalThis.__meteora_owner_kp = await getKeypair();
  }
  return globalThis.__meteora_owner_kp;
}

const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const OUT_PREF = String(process.env.SELL_OUT_MINT || 'WSOL').toUpperCase() === 'USDC' ? USDC_MINT : WSOL_MINT;

const DEFAULT_SLIPPAGE_BPS = Number(process.env.SLIPPAGE_BPS ?? 2000);
const DEFAULT_RETRIES = Number(process.env.METEORA_RETRIES ?? 30);
const DEFAULT_DELAY_MS = Number(process.env.METEORA_DELAY_MS ?? 3000);

const JUP_CU_WINS = String(process.env.JUP_CU_WINS ?? 'true') === 'true';
const JUP_CU_PRICE_ULO =
  Number.isFinite(Number(process.env.JUP_CU_PRICE_ULO))
    ? Number(process.env.JUP_CU_PRICE_ULO)
    : Number(process.env.JUP_CU_PRICE ?? 0);

const JUP_SHARED_ACCOUNTS = String(process.env.JUP_SHARED_ACCOUNTS ?? 'false') === 'true';
const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS ?? 8000);
const HTTP_RETRIES = Number(process.env.HTTP_RETRIES ?? 1);
export const METEORA_ENABLED = String(process.env.METEORA_ENABLED ?? 'true') === 'true';

const RECORD_BUY_ON_SUCCESS = String(process.env.RECORD_BUY_ON_SUCCESS ?? 'false') === 'true';
const RECORD_BUY_FETCH_FEE = String(process.env.RECORD_BUY_FETCH_FEE ?? 'true') === 'true';
const BROADCAST_FANOUT = Math.max(1, Number(process.env.RPC_BROADCAST_FANOUT ?? process.env.BROADCAST_FANOUT ?? 2));

const ONLY_DEXES_METEORA = mapOnlyDexes('meteora');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b58 = (x) => {
  try {
    if (!x) return 'unknown';
    if (typeof x === 'string') return x;
    if (x instanceof PublicKey) return x.toBase58();
    if (typeof x?.toBase58 === 'function') return x.toBase58();
    return String(x);
  } catch {
    return 'unknown';
  }
};
const isNoRouteMsg = (s = '') =>
  /NO_ROUTES_FOUND|COULD_NOT_FIND_ANY_ROUTE|no_routes_found|route not found|no route/i.test(String(s));

/* ------------------------- Dexscreener pool discovery --------------------- */
async function findMeteoraPoolAddress(tokenMint) {
  try {
    const url = `https://api.dexscreener.com/latest/dex/pairs/solana/${tokenMint}`;
    const res = await jFetch(url, { timeoutMs: HTTP_TIMEOUT_MS, retries: HTTP_RETRIES, domain: 'DEX', tag: 'DEX' });
    if (!res.ok) return null;
    const json = await res.json();
    const pairs = Array.isArray(json?.pairs) ? json.pairs : [];
    const isMeteora = (id) => String(id || '').toLowerCase().includes('meteora');

    let best = null;
    let bestUsd = -1;
    for (const p of pairs) {
      if (!isMeteora(p?.dexId)) continue;
      const a = p?.baseToken?.address;
      const b = p?.quoteToken?.address;
      const touchesWsol = a === WSOL_MINT || b === WSOL_MINT;
      const touchesUsdc = a === USDC_MINT || b === USDC_MINT;
      if (!touchesWsol && !touchesUsdc) continue;
      const liqUsd = Number(p?.liquidity?.usd ?? (p?.liquidity?.base ?? 0) * (p?.priceUsd ?? 0));
      if (Number.isFinite(liqUsd) && liqUsd > bestUsd) {
        bestUsd = liqUsd;
        best = p;
      }
    }
    return best?.pairAddress || null;
  } catch {
    return null;
  }
}

/* ------------------------------ Arg normalizer ---------------------------- */
function normalizeArgs(input) {
  const obj = typeof input === 'object' ? input : {};
  let inMint = obj.inMint || obj.inputMint || obj.mintIn || null;
  let outMint = obj.outMint || obj.outputMint || obj.mintOut || null;

  if (!inMint && !outMint && obj.tokenMint) {
    inMint = WSOL_MINT;
    outMint = obj.tokenMint;
  }

  const amount =
    Number.isFinite(Number(obj.amountBaseUnits)) ? Number(obj.amountBaseUnits)
      : Number.isFinite(Number(obj.amountLamports)) ? Number(obj.amountLamports)
      : Number.isFinite(Number(obj.amountIn)) ? Math.floor(Number(obj.amountIn) * 1e9)
      : Number.isFinite(Number(obj.amount)) ? Number(obj.amount)
      : 0;

  return {
    inMint: String(inMint || ''),
    outMint: String(outMint || ''),
    amountInBaseUnits: Math.max(0, Math.floor(amount)),
    slippageBps: Number.isFinite(Number(obj.slippageBps)) ? Number(obj.slippageBps) : DEFAULT_SLIPPAGE_BPS,
    retries: Math.max(1, Number(obj.retries ?? DEFAULT_RETRIES)),
    delayMs: Math.max(0, Number(obj.delayMs ?? DEFAULT_DELAY_MS)),
    dryRun: !!obj.dryRun,
    notifyOnSuccess: !!obj.notifyOnSuccess,
    notifyOnError: !!obj.notifyOnError,
    recordBuy: !!obj.recordBuy,
  };
}

/* ------------------------------ Quote builder ------------------------------ */
async function jupQuoteMeteora({ inMint, outMint, amount, slippageBps }) {
  try {
    const ensurePk = async (mint) => {
      try {
        return new PublicKey(String(mint)).toBase58();
      } catch {
        await new Promise((r) => setTimeout(r, 0));
        try {
          return new PublicKey(String(mint)).toBase58();
        } catch {
          return String(mint);
        }
      }
    };
    inMint = await ensurePk(inMint);
    outMint = await ensurePk(outMint);

    // stringify cleanly
    const safeIn = inMint?.toString?.() || String(inMint);
    const safeOut = outMint?.toString?.() || String(outMint);
    const amountStr = String(Number(amount) || 0);
    const slBps = String(Number(slippageBps || DEFAULT_SLIPPAGE_BPS));

    // safe builder: prefer canonical buildQuoteUrl but fallback if missing
    const safeBuildQuoteUrl = (params = {}, baseOverride = null) => {
      if (typeof buildQuoteUrl === 'function') {
        try { return buildQuoteUrl(params, baseOverride); } catch (e) { /* fall through */ }
      }
      // fallback manual builder using jupUrl (keeps behavior if buildQuoteUrl not imported)
      const qs = new URLSearchParams({
        inputMint: params.inputMint,
        outputMint: params.outputMint,
        amount: String(params.amount),
        slippageBps: String(params.slippageBps),
        swapMode: params.swapMode || 'ExactIn',
        asLegacyTransaction: params.asLegacyTransaction ? 'true' : 'false',
        onlyDirectRoutes: params.onlyDirectRoutes ? 'true' : 'false',
        restrictIntermediateTokens: params.restrictIntermediateTokens ? 'true' : 'false',
        maxAccounts: String(params.maxAccounts || (process.env.JUP_MAX_ACCOUNTS ?? 64)),
      });
      if (params.onlyDexes) qs.set('onlyDexes', params.onlyDexes);
      return (baseOverride || (typeof jupUrl === 'function' ? jupUrl('/') : (process.env.JUP_BASE_URL || 'https://api.jup.ag'))) 
        .replace(/\/$/, '') + '/swap/v1/quote?' + qs.toString();
    };

    // helper to make restricted/unrestricted quote URLs
    const makeUrl = (restrict) => {
      const onlyDexes = restrict ? 'Meteora,Meteora DLMM' : undefined;
      return safeBuildQuoteUrl({
        inputMint: safeIn,
        outputMint: safeOut,
        amount: amountStr,
        slippageBps: slBps,
        swapMode: 'ExactIn',
        asLegacyTransaction: false,
        onlyDirectRoutes: true,
        restrictIntermediateTokens: true,
        onlyDexes,
        maxAccounts: (process.env.JUP_MAX_ACCOUNTS ?? 64),
      });
    };

    // try restricted first (Meteora-only)
    let url = makeUrl(true);
    log(`[METEORA] requesting JUP quote -> ${url}`);

    // build headers (use makeJupHeaders if available)
    const headers = (typeof makeJupHeaders === 'function') ? makeJupHeaders() : (JUP_HEADERS || {});

    let res;
    try {
      res = await withJupQuotaForMint(safeIn, () =>
        jFetch(url, {
          headers,
          timeoutMs: HTTP_TIMEOUT_MS,
          retries: HTTP_RETRIES,
          on429: jup429Hook,
          domain: 'JUPITER',
          tag: 'JUPITER',
        })
      );
    } catch (fetchErr) {
      log(`[METEORA] jupQuoteMeteora fetch error (restricted): ${fetchErr?.message || fetchErr}`);
      if (String(url).includes('onlyDexes')) {
        log('[METEORA] ⚠️ restricted fetch failed -> attempting unrestricted quote');
        url = makeUrl(false);
        try {
          res = await withJupQuotaForMint(safeIn, () =>
            jFetch(url, {
              headers,
              timeoutMs: HTTP_TIMEOUT_MS,
              retries: HTTP_RETRIES,
              on429: jup429Hook,
              domain: 'JUPITER',
              tag: 'JUPITER',
            })
          );
        } catch (fetchErr2) {
          log(`[METEORA] jupQuoteMeteora fetch error (unrestricted): ${fetchErr2?.message || fetchErr2}`);
          return null;
        }
      } else {
        return null;
      }
    }

    // handle non-ok responses (and retry unrestricted on parse errors)
    if (res && !res.ok) {
      const txt = (await res.text().catch(() => '')).slice(0, 800);
      const low = txt.toLowerCase();

      if ((txt && (txt.includes('WrongSize') || txt.includes('cannot be parsed'))) && String(url).includes('onlyDexes')) {
        log('[METEORA] ⚠️ restricted quote rejected (parse) -> retrying unrestricted');
        url = makeUrl(false);
        try {
          res = await withJupQuotaForMint(safeIn, () =>
            jFetch(url, {
              headers,
              timeoutMs: HTTP_TIMEOUT_MS,
              retries: HTTP_RETRIES,
              on429: jup429Hook,
              domain: 'JUPITER',
              tag: 'JUPITER',
            })
          );
        } catch (retryErr) {
          log(`[METEORA] retry fetch failed: ${retryErr?.message || retryErr}`);
          return null;
        }
      } else {
        if (res.status === 429) {
          try { report429Host(new URL(process.env.JUP_BASE_URL || process.env.JUP_API_URL || 'https://api.jup.ag').host); } catch { report429(15000); }
        }
        log(`[METEORA] jupQuoteMeteora non-ok response (${res.status}): ${txt}`);
        return null;
      }
    }

    const json = await res.json().catch(() => null);
    let route = json && Array.isArray(json.data) ? json.data[0] : null;

    // filter Meteora routes manually if fallback was used
    if (route && !route.marketInfos?.some?.(m => /meteora/i.test(m.label || m.market || ''))) {
      const all = (json?.data || []).filter(r =>
        r.marketInfos?.some?.(m => /meteora/i.test(m.label || m.market || ''))
      );
      if (all.length) route = all[0];
    }

    return route || null;
  } catch (err) {
    log(`[METEORA] jupQuoteMeteora error: ${err?.message || err}`);
    return null;
  }
}


/* -----------------------
   NEW: DLMM LP approximator via micro-probe
   - Uses tiny WSOL -> token probe and reverse quote to estimate round-trip impact
   - Infers approx liquidity in SOL (heuristic). Returns number (SOL units) or 0.
   - Safe: caps, returns 0 on error/no-route, conservative defaults.
   - This is the B-hybrid fallback to unlock DLMM buys until full on-chain SDK is available.
*/
export async function getDlmmLpSol(tokenMint, opts = {}) {
  try {
    if (!tokenMint) return 0;
    if (!METEORA_ENABLED) return 0;

    const probeSol = Number(opts.probeSol ?? 0.001); // default 0.001 SOL
    const probeLamports = Math.max(1, Math.floor(probeSol * 1e9));
    const maxCapSol = Number(opts.maxCapSol ?? 20000); // cap unrealistic results to 20k SOL

    // Step 1: WSOL -> token (restricted to Meteora)
    const buyRoute = await jupQuoteMeteora({ inMint: WSOL_MINT, outMint: tokenMint, amount: probeLamports });
    if (!buyRoute) return 0;

    const tokenOutAmount = Number(buyRoute?.outAmount ?? buyRoute?.out_amount ?? 0);
    if (!tokenOutAmount || tokenOutAmount <= 0) return 0;

    // Step 2: token -> WSOL for the tokenOutAmount (reverse quote)
    const sellRoute = await jupQuoteMeteora({ inMint: tokenMint, outMint: WSOL_MINT, amount: tokenOutAmount });
    if (!sellRoute) return 0;

    const backLamports = Number(sellRoute?.outAmount ?? sellRoute?.out_amount ?? 0);
    if (!backLamports || backLamports <= 0) return 0;

    // If backLamports >= probeLamports, tiny arbitrage/no impact -> huge LP (treat as very deep)
    if (backLamports >= probeLamports) {
      return Math.min(maxCapSol, probeSol * 10); // treat as deep but bounded
    }

    // Round-trip impact fraction
    const impact = (probeLamports - backLamports) / Math.max(1, probeLamports);
    if (!Number.isFinite(impact) || impact <= 0) return 0;

    // Heuristic: For small trades on many AMMs, price impact ≈ tradeSize / liquidity.
    // So liquidity ≈ tradeSize / impact. We return liquidity in SOL units.
    const impliedLiquidityLamports = Math.max(0, probeLamports / impact);
    const impliedLiquiditySol = impliedLiquidityLamports / 1e9;

    // Safety caps and sanity checks
    if (!Number.isFinite(impliedLiquiditySol) || impliedLiquiditySol <= 0) return 0;
    const capped = Math.min(impliedLiquiditySol, maxCapSol);
    return capped;
  } catch (e) {
    log(`[METEORA] getDlmmLpSol error: ${String(e?.message || e)}`);
    return 0;
  }
}

/* ----------------------- ATA helpers ------------------------------------- */
async function hasAta(conn, owner, mintPk) {
  try {
    const list = await conn.getParsedTokenAccountsByOwner(owner, { mint: mintPk }, 'confirmed');
    return Array.isArray(list?.value) && list.value.length > 0;
  } catch {
    return false;
  }
}

async function ensureAtaExistsForMint(mintStr) {
  const METEORA_PRECREATE_ATA = String(process.env.METEORA_PRECREATE_ATA ?? 'true') === 'true';
  if (!METEORA_PRECREATE_ATA) return;
  try {
    const mint = new PublicKey(mintStr);
    if (b58(mint) === WSOL_MINT) return;

    const owner = (await ownerKp()).publicKey;
    const conn = rpc.getConnection('confirmed');
    if (await hasAta(conn, owner, mint)) return;

    const ata = await getAssociatedTokenAddress(mint, owner, false);
    const ix = createAssociatedTokenAccountInstruction(owner, ata, owner, mint);
    const bh = await rpc.withRpcHedge((c) => c.getLatestBlockhash(), { commitment: 'confirmed', fanout: 2 });
    const tx = new Transaction({ recentBlockhash: bh.blockhash, feePayer: owner }).add(ix);
    tx.sign(await ownerKp());

    const sig = await rpc.broadcastRawTransaction(tx, {
      commitment: 'confirmed',
      skipPreflight: false,
      fanout: BROADCAST_FANOUT,
      maxRetries: 3,
    });
    await rpc.confirmSignatureHedge?.(sig, 'confirmed');
    log(`[METEORA] created ATA for ${b58(mint)} | https://solscan.io/tx/${sig}`);
  } catch (e) {
    log(`[METEORA] ensure-ATA warning: ${e?.message || e}`);
  }
}

/* -------------------------------- Swap exec ------------------------------- */
async function jupSwapFromRoute(route, slippageBps) {
  const owner = await ownerKp();
  const body = {
    quoteResponse: route,
    userPublicKey: b58(owner.publicKey),
    wrapAndUnwrapSol: true,
    dynamicComputeUnitLimit: true,
    asLegacyTransaction: false,
    useSharedAccounts: JUP_SHARED_ACCOUNTS,
    slippageBps: Number.isFinite(Number(slippageBps)) ? Number(slippageBps) : Number(route?.slippageBps ?? DEFAULT_SLIPPAGE_BPS),
    ...(JUP_CU_WINS && JUP_CU_PRICE_ULO > 0
      ? { computeUnitPriceMicroLamports: JUP_CU_PRICE_ULO }
      : { prioritizationFeeLamports: 'auto' }),
  };

  const inputHint = route?.inputMint || route?.routePlan?.[0]?.swapInfo?.inputMint || '';
  const res = await withJupQuotaForMint(inputHint, () =>
    jFetch(jupUrl('/swap/v1/swap'), {
      method: 'POST',
      headers: JUP_HEADERS,
      body: JSON.stringify(body),
      timeoutMs: HTTP_TIMEOUT_MS,
      retries: HTTP_RETRIES,
      on429: jup429Hook,
      domain: 'JUPITER',
      tag: 'JUPITER',
    })
  );

  if (!res.ok) {
    if (res.status === 429) {
      try { report429Host(new URL(JUPITER_API_URL).host); } catch { report429(15000); }
    }
    const txt = (await res.text().catch(() => '')).slice(0, 280);
    if (res.status === 400 && isNoRouteMsg(txt)) throw new Error('NO_ROUTE');
    throw new Error(`SWAP_HTTP_${res.status}:${txt}`);
  }

  const json = await res.json();
  if (!json?.swapTransaction) throw new Error('SWAP_NO_TX');

  const tx = VersionedTransaction.deserialize(Buffer.from(json.swapTransaction, 'base64'));
  tx.sign([owner]);
  const sig = await sendWithJitoFallback(null, tx, {
    commitment: 'confirmed',
    skipPreflight: false,
    maxRetries: 3,
    broadcastFanout: BROADCAST_FANOUT,
  });
  return sig;
}

/* ----------------------- Router-agnostic connection ----------------------- */
const getConn = (commitment = 'confirmed') => {
  try {
    if (typeof rpc.getConnection === 'function') return rpc.getConnection(commitment);
    if (typeof rpc.getPrimaryConnection === 'function') return rpc.getPrimaryConnection(commitment);
  } catch {}
  throw new Error('[meteoraSwapRaw] No rpc.getConnection/getPrimaryConnection in rpcRouter.mjs');
};

/* --------------------------------- Public --------------------------------- */
export async function tryMeteoraRawSwap(args = {}) {
  try {
    if (!METEORA_ENABLED) {
      if (args.notifyOnError) notify(`ℹ️ ${bold('Meteora path disabled')}`);
      return { txid: null, venue: 'JUP-Meteora', reason: 'DISABLED' };
    }

    const { inMint, outMint, amountInBaseUnits, slippageBps, retries, delayMs, dryRun, notifyOnSuccess, notifyOnError, recordBuy } =
      normalizeArgs(args);

    if (!inMint || !outMint || amountInBaseUnits <= 0) {
      log(`[METEORA] ❌ Bad inputs: in=${inMint} out=${outMint} amt=${amountInBaseUnits}`);
      if (notifyOnError) notify(`⛔ ${bold('Meteora path stopped')}\n${bold('Reason')}: ${escapeHtml('BAD_INPUT')}`);
      return { txid: null, venue: 'JUP-Meteora', reason: 'BAD_INPUT' };
    }

    const isBuy = inMint === WSOL_MINT && outMint !== WSOL_MINT;
    const isSell = outMint === WSOL_MINT || outMint === USDC_MINT;

    let poolAddr = null;
    if (isBuy) {
      log(`[METEORA] 🔎 Looking up DLMM pool for ${outMint}…`);
      poolAddr = await findMeteoraPoolAddress(outMint);
      if (!poolAddr) {
        log(`[METEORA] ❌ No Meteora DLMM pool for ${outMint}`);
        if (notifyOnError) notify(`ℹ️ ${bold('Meteora path not ready')}\n${bold('Reason')}: POOL_NOT_FOUND\n${bold('Mint')}: ${code(outMint)}`);
        return { txid: null, venue: 'JUP-Meteora', reason: 'POOL_NOT_FOUND' };
      }
      if (dryRun) return { txid: null, venue: 'JUP-Meteora', poolAddress: poolAddr, reason: 'NEXT_STEP_METEORA_DETECTED_DRYRUN' };
    }

    try {
      if (isBuy) await ensureAtaExistsForMint(outMint);
      else if (isSell && outMint === USDC_MINT) await ensureAtaExistsForMint(outMint);
    } catch (e) {
      log(`[METEORA] ensure-ATA precheck warning: ${e?.message || e}`);
    }

    let lastErr = '';
    for (let i = 1; i <= Math.max(1, retries); i++) {
      try {
        log(`[METEORA] 💬 Quote attempt ${i}/${retries} (in=${inMint} out=${outMint} amount=${amountInBaseUnits})`);
        const route = await jupQuoteMeteora({ inMint, outMint, amount: amountInBaseUnits, slippageBps });

        // 🩵 PATCH: stop retry loop early on restricted/parse/no-route results
        if (!route) {
          lastErr = 'NO_ROUTE';
          log('[METEORA] ⚡ restricted or empty route detected — breaking retry loop');
          break;
        }

        const sig = jupSwapRace
          ? await jupSwapRace(route, { slippageBps, restrictDex: ['Meteora', 'Meteora DLMM'] })
          : await jupSwapFromRoute(route, slippageBps);
        log(`[METEORA] ✅ Swap via JUP-Meteora | TX: https://solscan.io/tx/${sig}`);
        const owner = await ownerKp();
        const buyAmount = isBuy ? amountInBaseUnits / 1e9 : undefined;
        const outLamports = isSell ? Number(route?.outAmount ?? 0) : undefined;

        try {
          if (isBuy && (recordBuy || RECORD_BUY_ON_SUCCESS)) {
            const conn = getConn('confirmed');
            let feeLamports = null;
            if (RECORD_BUY_FETCH_FEE) {
              try {
                const tx = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' });
                feeLamports = tx?.meta?.fee ?? null;
              } catch {}
            }
            await recordBuyLedger({
              mint: outMint,
              buySol: buyAmount ?? 0,
              qtyTokens: 0,
              txid: sig,
              venue: 'JUP-Meteora',
              feeLamports: Number.isFinite(feeLamports) ? feeLamports : undefined,
            });
          }
        } catch (e) {
          log(`[METEORA] ⚠️ recordBuy skipped: ${e?.message || e}`);
        }

        if (notifyOnSuccess) {
          const amtText = isBuy
            ? `${(buyAmount ?? 0).toFixed(6)} SOL`
            : `${((outLamports ?? 0) / 1e9).toFixed(6)} ${outMint === USDC_MINT ? 'USDC' : 'SOL'}`;
          notify(`✅ ${bold('Swap confirmed')} via Meteora (${isBuy ? 'BUY' : 'SELL'}) for ${escapeHtml(amtText)}\nTX: ${link(`https://solscan.io/tx/${sig}`)}`);
        }

        const base = { txid: sig, venue: 'JUP-Meteora', poolAddress: poolAddr || undefined };
        if (isSell) return { ...base, outLamports, amountOut: outLamports };
        return { ...base, spentLamports: isBuy ? amountInBaseUnits : undefined, buyAmount };

      } catch (e) {
        lastErr = String(e?.message || e);

        // 🩵 PATCH: stop retries on restricted or parse errors
        if (/restricted|parse/i.test(lastErr)) {
          log(`[METEORA] ⚡ restricted/parse error detected — stopping retries`);
          break;
        }

        if (lastErr.includes('429') || lastErr.includes('RATE_LIMIT')) {
          try { report429Host(new URL(JUPITER_API_URL).host); } catch { report429(15000); }
        } else if (/HTTP_\d+/.test(lastErr)) report429(6000);
        log(`[METEORA] ❌ attempt ${i} failed: ${lastErr}`);
      }

      if (i < retries) await sleep(delayMs);
    }

    if (notifyOnError) notify(`⛔ ${bold('Meteora path stopped')}\n${bold('Reason')}: ${escapeHtml(lastErr || 'GIVE_UP')}`);
    return { txid: null, venue: 'JUP-Meteora', reason: lastErr || 'GIVE_UP' };
  } catch (err) {
    log(`[METEORA] ❌ Fallback failed: ${err.stack || err.message}`);
    if (args?.notifyOnError) notify(`⛔ ${bold('Meteora path stopped')}\n${bold('Reason')}: ERR`);
    return { txid: null, venue: 'JUP-Meteora', reason: 'ERR' };
  }
}

export async function tryMeteoraRawSell({ tokenMint, amountBaseUnits, slippageBps, outMint } = {}) {
  const inMint = String(tokenMint || '');
  const destMint = String(outMint || OUT_PREF);
  return tryMeteoraRawSwap({ inMint, outMint: destMint, amountInBaseUnits: Number(amountBaseUnits || 0), slippageBps });
}

export { findMeteoraPoolAddress };
export default { tryMeteoraRawSwap, tryMeteoraRawSell, findMeteoraPoolAddress, getDlmmLpSol };

export async function meteoraRawSwap(args = {}) {
  return await tryMeteoraRawSwap(args);
}
