// File: tools/swap-usdc-to-sol.mjs
// Swap USDC -> SOL (unwraps WSOL to native SOL) using Jupiter v6
// Patched to use:
//  - router-powered RPC (hedged reads + broadcast send)
//  - resilient jFetch with Jupiter headers + 429 hook
//  - withJupQuotaForMint gating (quote keyed to OUTPUT mint, swap keyed to INPUT mint)
//  - env-driven timeouts/retries/CU price; honors NO_JUPITER
//
// Usage:
//   node tools/swap-usdc-to-sol.mjs                 # swap all (leaves tiny dust)
//   node tools/swap-usdc-to-sol.mjs 12.34           # swap 12.34 USDC

import '../bot/utils/env.mjs';            // ensure .env is loaded consistently
import dotenv from 'dotenv';
dotenv.config();

import { VersionedTransaction, PublicKey } from '@solana/web3.js';
import { getKeypair, walletRead } from '../bot/utils/wallet.mjs';
import { jFetch } from '../bot/utils/http.mjs';
import {
  withJupQuotaForMint,
  jup429Hook,
  report429,
} from '../bot/utils/rateLimiters.mjs';
import {
  broadcastRawTransaction,
  confirmSignatureHedge,
} from '../bot/utils/rpcRouter.mjs';

/* --------------------------- Config & constants --------------------------- */

const SLIPPAGE_BPS = Number.isFinite(Number(process.env.SELL_SLIPPAGE_BPS))
  ? Number(process.env.SELL_SLIPPAGE_BPS)
  : (Number(process.env.SLIPPAGE_BPS) || 150); // default 1.5%

// Prefer JUP_CU_PRICE_ULO, fall back to JUP_PRIORITY_FEE_MICROLAMPORTS, then 20_000
const CU_PRICE_ULO = (Number.isFinite(Number(process.env.JUP_CU_PRICE_ULO))
  ? Number(process.env.JUP_CU_PRICE_ULO)
  : (Number.isFinite(Number(process.env.JUP_PRIORITY_FEE_MICROLAMPORTS))
      ? Number(process.env.JUP_PRIORITY_FEE_MICROLAMPORTS)
      : 20_000));

const BASE = String(process.env.JUP_BASE_URL || 'https://quote-api.jup.ag').replace(/\/+$/, '');
const NO_JUPITER = String(process.env.NO_JUPITER ?? 'false').toLowerCase() === 'true';

const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const WSOL = new PublicKey('So11111111111111111111111111111111111111112');

const H = {
  Origin: 'https://jup.ag',
  'User-Agent': 'Mozilla/5.0',
  Accept: 'application/json',
  ...(process.env.JUP_API_KEY ? { 'x-api-key': process.env.JUP_API_KEY } : {}),
};

// Allow env override; fall back to sane defaults from http.mjs
const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS ?? 8000);
const HTTP_RETRIES    = Math.max(0, Number(process.env.HTTP_RETRIES ?? 1));

/* -------------------------------- Helpers --------------------------------- */

function pickFirstRoute(json) {
  if (!json) return null;
  if (Array.isArray(json.data)) {
    const r = json.data[0];
    if (!r) return null;
    const outAmt = Number(r?.outAmount ?? 0);
    return outAmt > 0 ? r : (Array.isArray(r?.routePlan) && r.routePlan.length ? r : null);
  }
  if (
    json.inputMint &&
    (Number(json.outAmount ?? 0) > 0 || (Array.isArray(json.routePlan) && json.routePlan.length > 0))
  ) {
    return json;
  }
  return null;
}

async function getUsdcUnits(pubkey) {
  // Returns USDC balance in raw units (decimals = 6) as BigInt.
  return walletRead(async (conn) => {
    const { value } = await conn.getTokenAccountsByOwner(pubkey, { mint: USDC }, 'confirmed');
    let units = 0n;
    for (const a of value) {
      const bal = await conn.getTokenAccountBalance(a.pubkey, 'confirmed');
      units += BigInt(bal?.value?.amount || '0');
    }
    return units;
  }, { commitment: 'confirmed' });
}

/* -------------------------------- Jupiter --------------------------------- */

async function jupQuote({ inMint, outMint, amountUnits }) {
  const qs = new URLSearchParams({
    inputMint: inMint.toBase58(),
    outputMint: outMint.toBase58(),
    amount: String(amountUnits),
    swapMode: 'ExactIn',
    slippageBps: String(SLIPPAGE_BPS),
    asLegacyTransaction: 'false',
    // keep routes simple & safe (mirrors our client defaults)
    onlyDirectRoutes: 'true',
    restrictIntermediateTokens: 'true',
    maxAccounts: String(Number(process.env.JUP_MAX_ACCOUNTS || 64)),
  });

  const url = `${BASE}/v6/quote?${qs.toString()}`;

  const res = await withJupQuotaForMint(outMint.toBase58(), () =>
    jFetch(url, {
      headers: H,
      timeout: HTTP_TIMEOUT_MS,
      retries: Math.max(1, HTTP_RETRIES),
      on429: jup429Hook,
    })
  );

  const txt = await res.text().catch(() => '');
  if (!res.ok) {
    if (res.status === 451 || NO_JUPITER) {
      throw new Error('JUP_DISABLED');
    }
    if (res.status === 429) report429(Number(process.env.HTTP_COOLDOWN_JUP_MS || 300000));
    throw new Error(`QUOTE_HTTP_${res.status}: ${txt.slice(0, 280)}`);
  }

  let json = null;
  try { json = txt ? JSON.parse(txt) : null; } catch { throw new Error('QUOTE_PARSE'); }

  const route = pickFirstRoute(json);
  if (!route) throw new Error('NO_ROUTE');
  return route;
}

async function jupBuildAndSend(route) {
  const body = {
    quoteResponse: route,
    userPublicKey: kp.publicKey.toBase58(),
    wrapAndUnwrapSol: true,               // unwrap WSOL -> native SOL
    dynamicComputeUnitLimit: true,
    dynamicSlippage: false,
    asLegacyTransaction: false,
    ...(Number.isFinite(CU_PRICE_ULO) && CU_PRICE_ULO > 0
      ? { computeUnitPriceMicroLamports: Number(CU_PRICE_ULO) }
      : { prioritizationFeeLamports: (Number.isFinite(Number(process.env.PRIORITIZATION_FEE_LAMPORTS))
          ? Number(process.env.PRIORITIZATION_FEE_LAMPORTS)
          : 'auto') }),
    ...(String(process.env.JUP_SHARED_ACCOUNTS ?? 'false').toLowerCase() === 'true'
      ? { useSharedAccounts: true }
      : {}),
  };

  const res = await withJupQuotaForMint(
    // key swap limiter to INPUT mint
    route.inputMint || route?.routePlan?.[0]?.swapInfo?.inputMint || USDC.toBase58(),
    () => jFetch(`${BASE}/v6/swap`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeout: Math.max(HTTP_TIMEOUT_MS, 10000),
      retries: Math.max(1, HTTP_RETRIES),
      on429: jup429Hook,
    })
  );

  const txt = await res.text().catch(() => '');
  if (!res.ok) {
    if (res.status === 451 || NO_JUPITER) throw new Error('JUP_DISABLED');
    if (res.status === 429) report429(Number(process.env.HTTP_COOLDOWN_JUP_MS || 300000));
    throw new Error(`SWAP_HTTP_${res.status}: ${txt.slice(0, 280)}`);
  }

  let json = null;
  try { json = txt ? JSON.parse(txt) : null; } catch {}
  const b64 = json?.swapTransaction;
  if (!b64) throw new Error('SWAP_NO_TX');

  const vtx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));
  vtx.sign([kp]);

  // Broadcast via RPC router (hedged fanout) and hedged confirmation
  const sig = await broadcastRawTransaction(vtx, {
    commitment: String(process.env.JUP_COMMITMENT || 'confirmed'),
    skipPreflight: false,
    fanout: Math.max(1, Number(process.env.RPC_BROADCAST_FANOUT || 2)),
    maxRetries: 3,
  });

  await confirmSignatureHedge(sig, { commitment: String(process.env.JUP_COMMITMENT || 'confirmed') });
  return sig;
}

/* --------------------------------- Main ----------------------------------- */

const kp = getKeypair();

(async () => {
  if (NO_JUPITER) {
    console.error('Swap disabled: NO_JUPITER=true');
    process.exit(1);
  }

  const [, , amountArgRaw] = process.argv;
  const amountArg = amountArgRaw?.toLowerCase?.();

  const usdcUnits = await getUsdcUnits(kp.publicKey);
  if (usdcUnits <= 0n) {
    console.log('No USDC balance found.');
    process.exit(0);
  }

  let toSellUnits = usdcUnits;
  if (amountArg && amountArg !== 'all') {
    const n = Number(amountArgRaw);
    if (!Number.isFinite(n) || n <= 0) throw new Error('Bad amount argument (expected positive number or "all")');
    toSellUnits = BigInt(Math.floor(n * 1e6)); // USDC has 6 decimals
    if (toSellUnits > usdcUnits) throw new Error('Amount exceeds USDC balance');
  } else {
    // leave tiny dust to avoid rounding/ATA surprises
    const dust = 100n; // 0.0001 USDC
    if (usdcUnits > dust) toSellUnits = usdcUnits - dust;
  }

  const ui = Number(toSellUnits) / 1e6;
  console.log(`Swapping ${ui.toFixed(6)} USDC -> SOL (slippage ${SLIPPAGE_BPS} bps)...`);

  const route = await jupQuote({
    inMint: USDC,
    outMint: WSOL,
    amountUnits: toSellUnits,
  });

  const sig = await jupBuildAndSend(route);
  console.log(`✅ Swap sent. Solscan: https://solscan.io/tx/${sig}`);
})().catch((e) => {
  const msg = String(e?.message || e);
  if (msg === 'JUP_DISABLED') {
    console.error('Swap blocked by policy: NO_JUPITER is enabled (or server returned 451).');
  } else if (msg === 'NO_ROUTE') {
    console.error('No viable route USDC → SOL at this size. Try a smaller amount or later.');
  } else {
    console.error('Swap failed:', msg);
  }
  process.exit(1);
});
