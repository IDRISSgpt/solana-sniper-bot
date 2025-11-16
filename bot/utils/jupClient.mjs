// File: bot/utils/jupClient.mjs
// HYBRID RESTORE VERSION (Option 2)
// ----------------------------------------------------------
// - Keeps the new Jupiter V6 wrapper architecture
// - Restores the canonical DEX normalization (CANON table)
// - Fully legacy-compatible with routerLadder, exitEngine,
//   wsLiqProbe, raydium/meteora filters, DLMM detection,
//   and old buy/sell gating logic.
// ----------------------------------------------------------

import { log } from "./logger.mjs";
import {
  quoteAndSwapV6,
  autoSellTokenJupiter,
  jupQuoteBuyBaseUnits
} from "./jupiterV6.mjs";

const LJ = (...a) => log(...a);

/* -------------------------------------------------------------------------- */
/*                   RESTORED CANONICAL DEX NORMALIZATION                     */
/* -------------------------------------------------------------------------- */
/*
  This is the EXACT canonical mapping your bot relied on:

    meteora  → ["Meteora", "Meteora DLMM"]
    raydium  → ["Raydium"]
    orca     → ["Orca"]
    phoenix  → ["Phoenix"]
    openbook → ["OpenBook"]
    pump     → ["Pump"]

  All router, AI gating, route observers, liquidity probes,
  exitability checks, and raw-swap fallback logic depend on this
  canonical normalization. DO NOT MODIFY.
*/

const CANON = {
  meteora: ["Meteora", "Meteora DLMM"],
  raydium: ["Raydium"],
  orca: ["Orca"],
  phoenix: ["Phoenix"],
  openbook: ["OpenBook"],
  pump: ["Pump"],
};

/* -------------------------------------------------------------------------- */
/*              REQUIRED: mapOnlyDexes (legacy-compatible version)            */
/* -------------------------------------------------------------------------- */

export function mapOnlyDexes(v) {
  if (!v) return "";

  // Accept arrays OR comma/space-separated strings
  const parts = (
    Array.isArray(v)
      ? v
      : String(v).split(/[,\s]+/)
  )
    .map((s) => s.trim())
    .filter(Boolean);

  const out = new Set();

  for (const p of parts) {
    const key = p.toLowerCase();
    const names = CANON[key] || [p];

    for (const n of names) {
      if (n) out.add(n);
    }
  }

  return Array.from(out).join(",");
}

/* -------------------------------------------------------------------------- */
/*                              QUOTE WRAPPER                                 */
/* -------------------------------------------------------------------------- */
export async function quoteV6(opts = {}) {
  const {
    inputMint,
    outputMint,
    amountLamports,
    slippageBps = 900,
    lpSol = null
  } = opts;

  if (!inputMint || !outputMint) {
    throw new Error("quoteV6: missing inputMint/outputMint");
  }
  if (!amountLamports || Number(amountLamports) <= 0) {
    throw new Error("quoteV6: invalid amount");
  }

  const r = await quoteAndSwapV6({
    inputMint,
    outputMint,
    amount: amountLamports,
    slippageBps,
    lpSol
  });

  if (!r?.ok || (!r?.reason && !r?.raw?.bestRoute)) {
    throw new Error("quoteV6: Quote failed / No route");
  }

  return r?.raw?.bestRoute || r.bestRoute || null;
}

/* -------------------------------------------------------------------------- */
/*                           BUILD SWAP WRAPPER                               */
/* -------------------------------------------------------------------------- */
export async function buildSwapV6(quoteResponse, opts = {}) {
  if (!quoteResponse) {
    throw new Error("buildSwapV6: missing quoteResponse");
  }
  return { quoteResponse, opts, vtx: null };
}

/* -------------------------------------------------------------------------- */
/*                              SEND SWAP WRAPPER                             */
/* -------------------------------------------------------------------------- */
export async function sendSwapV6(quoteResponse, opts = {}) {
  if (!quoteResponse) {
    throw new Error("sendSwapV6: missing quoteResponse");
  }

  const { inputMint, outputMint } = quoteResponse;
  const amount =
    quoteResponse?.inAmount ??
    quoteResponse?.amount ??
    quoteResponse?.inputAmount ??
    null;

  if (!amount) {
    throw new Error("sendSwapV6: no amount found in quoteResponse");
  }

  const r = await quoteAndSwapV6({
    inputMint,
    outputMint,
    amount,
    slippageBps: opts?.slippageBps ?? 900,
    lpSol: opts?.lpSol ?? null
  });

  if (!r?.ok) {
    throw new Error(`sendSwapV6: swap failed | reason=${r?.reason}`);
  }

  return r.txid;
}

/* -------------------------------------------------------------------------- */
/*                     clientQuoteAndSwapV6 (full pipeline)                   */
/* -------------------------------------------------------------------------- */
export async function clientQuoteAndSwapV6(opts = {}) {
  return quoteAndSwapV6(opts);
}

/* -------------------------------------------------------------------------- */
/*                               isRouteReady                                  */
/* -------------------------------------------------------------------------- */
export async function isRouteReady(opts = {}) {
  try {
    const r = await quoteV6(opts);
    return !!r;
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/*                      EXPORT SURFACE — REQUIRED                             */
/* -------------------------------------------------------------------------- */
export default {
  quoteV6,
  buildSwapV6,
  sendSwapV6,
  clientQuoteAndSwapV6,
  isRouteReady,
  jupQuoteBuyBaseUnits,
  mapOnlyDexes
};

// End of HYBRID RESTORE VERSION
