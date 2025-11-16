// File: bot/utils/pumpPortalSwapRaw.mjs
//
// Purpose: “Raw” PumpPortal adapter implemented via Jupiter v6 restricted to Pump venues.
// Shape for SELL: { txid, amountOut } where amountOut is lamports of WSOL/USDC out.
// Shape for BUY : returns { txid } (not used by autosell).
//
// Notes:
// - Headers and quota handled with shared JUP_HEADERS + withJupQuotaForMint.
// - Pre-creates output ATA for USDC out to avoid 3012 (opt-in via PUMP_PRECREATE_ATA=true).
// - Unified sender via sendTx.mjs; HTML-safe Telegram pings.
// - Minimal, focused for autosell SELL path.

import dotenv from 'dotenv';
dotenv.config();

import { PublicKey, VersionedTransaction, Transaction } from '@solana/web3.js';
import { getAssociatedTokenAddress, createAssociatedTokenAccountInstruction } from '@solana/spl-token';

import { jFetch } from './http.mjs';
import { log } from './logger.mjs';
import * as rpc from './rpcRouter.mjs';
import { getKeypair } from './wallet.mjs';
import { sendWithJitoFallback } from './sendTx.mjs';

import {
  withJupQuotaForMint,
  report429,
  report429Host,
  jup429Hook,
} from './rateLimiters.mjs';

import { JUP_BASE_URL as JUPITER_API_URL, JUP_HEADERS, jupUrl } from './jupBase.mjs';

// Map helper (fallback to jupClient if venueRouter is absent)
let mapOnlyDexes = (v) => String(v || '');
try { ({ mapOnlyDexes } = await import('./venueRouter.mjs')); } catch {
  try { ({ mapOnlyDexes } = await import('./jupClient.mjs')); } catch {}
}

/* ------------------------------ ENV ------------------------------ */
const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const OUT_PREF = String(process.env.SELL_OUT_MINT || 'WSOL').toUpperCase() === 'USDC' ? USDC : WSOL;

const ONLY_PUMP = mapOnlyDexes('pump') || 'Pump';
const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS ?? 8000);
const HTTP_RETRIES    = Number(process.env.HTTP_RETRIES ?? 1);
const PUMP_PRECREATE_ATA = String(process.env.PUMP_PRECREATE_ATA ?? 'true') === 'true';
const BROADCAST_FANOUT = Math.max(1, Number(process.env.RPC_BROADCAST_FANOUT ?? 2));

async function owner() {
  if (!globalThis.__pump_owner_kp) globalThis.__pump_owner_kp = await getKeypair();
  return globalThis.__pump_owner_kp;
}

/* ------------------------------ Helpers --------------------------- */
function pickFirstRoute(json) {
  if (!json) return null;
  if (Array.isArray(json.data)) {
    const r = json.data[0]; if (!r) return null;
    const outAmt = Number(r.outAmount ?? 0);
    return outAmt > 0 ? r : (r.routePlan ? r : null);
  }
  if (json.inputMint && (Number(json.outAmount ?? 0) > 0 || (Array.isArray(json.routePlan) && json.routePlan.length > 0))) return json;
  return null;
}

async function ensureAtaFor(mintStr) {
  if (!PUMP_PRECREATE_ATA) return;
  try {
    if (mintStr === WSOL) return;
    const kp = await owner();
    const mint = new PublicKey(mintStr);
    const conn = rpc.getConnection('confirmed');
    const list = await conn.getParsedTokenAccountsByOwner(kp.publicKey, { mint }, 'confirmed');
    if (Array.isArray(list?.value) && list.value.length > 0) return;

    const ata = await getAssociatedTokenAddress(mint, kp.publicKey, false);
    const ix  = createAssociatedTokenAccountInstruction(kp.publicKey, ata, kp.publicKey, mint);
    const bh  = await rpc.withRpcHedge(c => c.getLatestBlockhash(), { commitment: 'confirmed', fanout: 2 });
    const tx  = new Transaction({ recentBlockhash: bh.blockhash, feePayer: kp.publicKey }).add(ix);
    tx.sign(kp);
    const sig = await rpc.broadcastRawTransaction(tx, {
      commitment: 'confirmed', fanout: BROADCAST_FANOUT, maxRetries: 3, skipPreflight: false,
    });
    await rpc.confirmSignatureHedge?.(sig, 'confirmed');
    log(`[PUMP] created ATA for ${mintStr} | https://solscan.io/tx/${sig}`);
  } catch (e) {
    log(`[PUMP] ensure-ATA warn: ${e?.message || e}`);
  }
}

/* ------------------------------- Quote ---------------------------- */
async function jupQuotePump({ inMint, outMint, amount, slippageBps }) {
  const qs = new URLSearchParams({
    inputMint: inMint, outputMint: outMint,
    amount: String(amount), slippageBps: String(slippageBps),
  });
  qs.append('onlyDexes', ONLY_PUMP);
  qs.append('onlyDirectRoutes', 'true');
  qs.append('restrictIntermediateTokens', 'true');
  qs.append('maxAccounts', '64');
  qs.append('swapMode', 'ExactIn');
  qs.append('asLegacyTransaction', 'false');

  const res = await withJupQuotaForMint(inMint, () =>
    jFetch(jupUrl('/swap/v1/quote?' + qs.toString()), {
      headers: JUP_HEADERS,
      timeoutMs: HTTP_TIMEOUT_MS,
      retries: HTTP_RETRIES,
      on429: jup429Hook,
      domain: 'JUPITER',
      tag: 'JUP_PUMP',
    })
  );

  if (!res.ok) {
    if (res.status === 429) { try { report429Host(new URL(JUPITER_API_URL).host); } catch { report429(15000); } }
    const txt = (await res.text().catch(()=>'')); // ignore details
    throw new Error(`QUOTE_HTTP_${res.status}:${String(txt).slice(0,200)}`);
  }
  const j = await res.json();
  return pickFirstRoute(j);
}

/* ------------------------------- Swap ----------------------------- */
async function jupSwap(route, slippageBps) {
  const kp = await owner();
  const body = {
    userPublicKey: kp.publicKey.toBase58(),
    quoteResponse: route,
    wrapAndUnwrapSol: true,
    dynamicComputeUnitLimit: true,
    asLegacyTransaction: false,
    slippageBps: Number(slippageBps) || Number(route?.slippageBps ?? 2000),
  };

  const res = await withJupQuotaForMint(route?.inputMint, () =>
    jFetch(jupUrl('/swap/v1/swap'), {
      method: 'POST',
      headers: { ...JUP_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: Math.max(HTTP_TIMEOUT_MS, 10000),
      retries: HTTP_RETRIES,
      on429: jup429Hook,
      domain: 'JUPITER',
      tag: 'JUP_PUMP_SWAP',
    })
  );
  if (!res.ok) {
    if (res.status === 429) { try { report429Host(new URL(JUPITER_API_URL).host); } catch { report429(15000); } }
    const txt = (await res.text().catch(()=>'')); throw new Error(`SWAP_HTTP_${res.status}:${String(txt).slice(0,200)}`);
  }
  const json = await res.json();
  const b64 = json?.swapTransaction;
  if (!b64) throw new Error('SWAP_NO_TX');
  const vtx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));
  vtx.sign([kp]);
  const sig = await sendWithJitoFallback(null, vtx, { commitment: 'confirmed', broadcastFanout: BROADCAST_FANOUT, maxRetries: 3, skipPreflight: false });
  return sig;
}

/* ------------------------------- Public --------------------------- */
/** SELL helper used by autosell ladder. */
export async function tryPumpPortalRawSell({ tokenMint, amountBaseUnits, slippageBps, outMint } = {}) {
  try {
    const inMint = String(tokenMint || '');
    const destMint = String(outMint || OUT_PREF);
    if (!inMint || !destMint || !Number.isFinite(Number(amountBaseUnits)) || Number(amountBaseUnits) <= 0) {
      return { txid: null, venue: 'PumpPortalRaw', reason: 'BAD_INPUT', amountOut: null };
    }
    // Pre-create USDC out ATA (WSOL doesn't need ATA)
    if (destMint === USDC) await ensureAtaFor(destMint);

    const route = await jupQuotePump({ inMint, outMint: destMint, amount: Number(amountBaseUnits), slippageBps: Number(slippageBps) || 2000 });
    if (!route) return { txid: null, venue: 'PumpPortalRaw', reason: 'NO_ROUTE', amountOut: null };

    const sig = await jupSwap(route, slippageBps);
    const amountOut = Number(route?.outAmount ?? 0) || null;
    log(`✅ PumpPortalRaw swap | https://solscan.io/tx/${sig}`, 'SELL');
    return { txid: sig, venue: 'PumpPortalRaw', amountOut };
  } catch (e) {
    log(`[PUMP] ❌ ${e?.message || e}`);
    return { txid: null, venue: 'PumpPortalRaw', reason: String(e?.message || e).slice(0,160), amountOut: null };
  }
}

export default { tryPumpPortalRawSell };
