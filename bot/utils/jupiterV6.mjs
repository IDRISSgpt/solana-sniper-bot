// File: bot/utils/jupiterV6.mjs
// Purpose: Unified Jupiter v6 Quote + Swap Engine (PRO-only rewrite)
// Mode: PRO-only (Ultra fully removed)
// Guardrails: G3 (Aggressive Sniper Mode) — minimal gating
// Retry budget: 2 attempts
// Tx sending: sendTx() (consistent with autoSell + exitEngine)
// Logging: FULL VERBOSE (per user request)
// Notes:
//   - All named exports preserved (quoteAndSwapV6, autoSellTokenJupiter, jupQuoteBuyBaseUnits)
//   - Default export preserved (object aggregating those functions)
//   - 100% compatible with existing architecture (autoBuy, autoSell, doctor, routeObserver)
//   - Relies on PRO-only jupBase.mjs

import dotenv from "dotenv";
dotenv.config();

import { VersionedTransaction } from "@solana/web3.js";
import { getConnection } from "./rpcRouter.mjs";
import sendTx from "./sendTx.mjs";

import {
  buildFullQuotePackage,
  buildFullSwapPackage,
  classifyJupErrorStatus,
  extractBestRoute,
  extractRouteInfo,
  rotateJupKey,
  logQuoteResult,
  logSwapAttempt,
} from "./jupBase.mjs";

import { log } from "./logger.mjs";

const LJ = (...a) => log(...a);

/* -------------------------------------------------------------------------- */
/*                         Global Constants + Modes                           */
/* -------------------------------------------------------------------------- */

const DRY_RUN = String(process.env.DRY_RUN || "").toLowerCase() === "true";
const FORCE_REAL = String(process.env.FORCE_REAL || "").toLowerCase() === "true";

// Retry budget
const MAX_RETRIES = 2;

// Aggressive mode (G3): minimal gating
const AGGRESSIVE_MODE = true;

/* -------------------------------------------------------------------------- */
/*                             Core Helpers                                   */
/* -------------------------------------------------------------------------- */

export function jupQuoteBuyBaseUnits(route) {
  if (!route?.outAmount) return null;
  return Number(route.outAmount);
}

function deserializeVtx(base64Str) {
  try {
    const buff = Buffer.from(base64Str, "base64");
    return VersionedTransaction.deserialize(buff);
  } catch (e) {
    LJ(`[jupiterV6] ❌ deserialize error: ${e}`);
    return null;
  }
}

async function sendVersionedTx(vtx) {
  const { connection } = await getConnection();
  try {
    const txid = await sendTx(vtx, connection, {
      commitment: "confirmed",
      skipPreflight: false,
    });
    if (!txid) throw new Error("sendTx returned blank txid");
    return txid.toString();
  } catch (e) {
    LJ(`[jupiterV6] ❌ sendVersionedTx error: ${e}`);
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/*                        Core: Perform REST Quote                            */
/* -------------------------------------------------------------------------- */

async function fetchJupQuote({
  inputMint,
  outputMint,
  amount,
  slippageBps,
  lpSol,
}) {
  try {
    const pkg = buildFullQuotePackage({
      inputMint,
      outputMint,
      amount,
      slippageBps,
      lpSol,
    });

    const res = await fetch(pkg.url, { headers: pkg.headers });
    const status = res.status;
    const text = await res.text();

    let json = null;
    let bestRoute = null;
    try {
      json = JSON.parse(text);
      bestRoute = extractBestRoute(json);
    } catch (e) {
      LJ(`[jupiterV6] ⚠️ Quote JSON parse error: ${e}`);
    }

    logQuoteResult(outputMint, status, bestRoute);

    return { status, text, json, bestRoute };
  } catch (e) {
    LJ(`[jupiterV6] ❌ Quote fetch error: ${e}`);
    return { status: null, text: null, json: null, bestRoute: null };
  }
}

/* -------------------------------------------------------------------------- */
/*                     Core: Perform REST Swap Attempt (PRO)                  */
/* -------------------------------------------------------------------------- */

async function fetchJupSwap({ asLegacy, mint }) {
  try {
    const pkg = buildFullSwapPackage({ asLegacy });

    logSwapAttempt({ mint, asLegacy });

    const res = await fetch(pkg.url, {
      method: "POST",
      headers: pkg.headers,
      body: JSON.stringify({}),
    });

    const status = res.status;
    const text = await res.text();

    return { status, text };
  } catch (e) {
    LJ(`[jupiterV6] ❌ Swap fetch error: ${e}`);
    return { status: null, text: null };
  }
}

/* -------------------------------------------------------------------------- */
/*                       Core Swap Executor (PRO-only)                        */
/* -------------------------------------------------------------------------- */

async function executeSwapPipeline({
  mint,
  asLegacy,
  bestRoute,
  retryIndex,
}) {
  // PRO swap attempt
  const res = await fetchJupSwap({
    asLegacy,
    mint,
  });

  const classification = classifyJupErrorStatus(res.status);

  if (classification === "ok") {
    let json = null;
    try {
      json = JSON.parse(res.text);
    } catch (e) {
      LJ(`[jupiterV6] ⚠️ PRO swap JSON parse error: ${e}`);
    }

    const base64 = json?.swapTransaction;

    if (!base64) {
      LJ(`[jupiterV6] ❌ PRO swap returned no swapTransaction`);
      return { ok: false, err: "NO_SWAP_TX", raw: res };
    }

    const vtx = deserializeVtx(base64);
    if (!vtx) return { ok: false, err: "DESERIALIZE_FAIL", raw: res };

    const txid = await sendVersionedTx(vtx);
    if (txid) {
      LJ(
        `[jupiterV6] ✅ PRO swap confirmed | mint=${mint} | retry=${retryIndex} | tx=${txid}`
      );
      return { ok: true, txid, raw: res };
    }

    LJ(`[jupiterV6] ❌ PRO sendTx failed`);
    return { ok: false, err: "SENDTX_FAIL", raw: res };
  }

  LJ(
    `[jupiterV6] ❌ PRO swap failed: status=${res.status} (${classification})`
  );

  return { ok: false, err: classification, raw: res };
}

/* -------------------------------------------------------------------------- */
/*                       Main: quoteAndSwapV6 (PRO-only)                      */
/* -------------------------------------------------------------------------- */

export async function quoteAndSwapV6({
  inputMint,
  outputMint,
  amount,
  slippageBps = 900,
  lpSol = null,
}) {
  LJ(
    `[jupiterV6] ▶️ quoteAndSwapV6 | in=${inputMint} → out=${outputMint} | amt=${amount} | slip=${slippageBps} | AGG_MODE=${AGGRESSIVE_MODE}`
  );

  let bestRoute = null;
  let asLegacy = false;
  let quoteAttempt = 0;

  while (quoteAttempt <= MAX_RETRIES) {
    const q = await fetchJupQuote({
      inputMint,
      outputMint,
      amount,
      slippageBps,
      lpSol,
    });

    const classification = classifyJupErrorStatus(q.status);

    if (classification === "ok" && q.bestRoute) {
      const r = q.bestRoute;

      const outAmount =
        r?.outAmount ??
        r?.out_amount ??
        r?.amountOut ??
        r?.amount_out ??
        r?.otherAmount ??
        null;

      if (outAmount === null || isNaN(Number(outAmount))) {
        LJ(
          `[jupiterV6] ❌ Quote route missing usable outAmount (got=${outAmount}) → QUOTE_FAIL`
        );
        return { ok: false, reason: "QUOTE_FAIL", raw: q };
      }

      r.outAmount = Number(outAmount);

      bestRoute = r;
      asLegacy = Boolean(q.json?.asLegacyTransaction) || false;

      LJ(
        `[jupiterV6] 💡 Quote success | normalized outAmount=${r.outAmount} | try=${quoteAttempt}`
      );

      break;
    }

    if (classification === "unauthorized") {
      LJ(`[jupiterV6] ⚠️ 401 unauthorized → rotating key`);
      rotateJupKey();
    }

    if (
      classification === "ratelimit" ||
      classification === "server_error"
    ) {
      LJ(
        `[jupiterV6] 🔁 quote retry | status=${q.status} | reason=${classification} | try=${quoteAttempt}`
      );
      quoteAttempt++;
      await new Promise((r) => setTimeout(r, 150));
      continue;
    }

    LJ(
      `[jupiterV6] ❌ quoteAndSwapV6: quote failed irrecoverably | status=${q.status} | class=${classification}`
    );
    return { ok: false, reason: "QUOTE_FAIL", raw: q };
  }

  if (!bestRoute) {
    LJ(`[jupiterV6] ❌ No route found after retries for mint=${outputMint}`);
    return { ok: false, reason: "NO_ROUTE", raw: null };
  }

  const routeInfo = extractRouteInfo(bestRoute);
  LJ(
    `[jupiterV6] 📊 RouteInfo | outAmount=${routeInfo.outAmount} | slipPct=${routeInfo.slippagePct} | impact=${routeInfo.priceImpactPct}`
  );

  if (DRY_RUN && !FORCE_REAL) {
    LJ(`[jupiterV6] 🧪 DRY_RUN active → would EXECUTE swap (skipped)`);
    return {
      ok: true,
      dryRun: true,
      outAmount: bestRoute.outAmount,
      routeInfo,
    };
  }

  /* ---------------------------------------------------------------------- */
  /*                             EXECUTE SWAP (PRO)                         */
  /* ---------------------------------------------------------------------- */

  let retryIndex = 0;

  while (retryIndex <= MAX_RETRIES) {
    const result = await executeSwapPipeline({
      mint: outputMint,
      asLegacy,
      bestRoute,
      retryIndex,
    });

    if (result.ok) return result;

    LJ(
      `[jupiterV6] 🔁 swap retry | reason=${result.err} | try=${retryIndex}/${MAX_RETRIES}`
    );

    retryIndex++;
    await new Promise((r) => setTimeout(r, 200));
  }

  LJ(`[jupiterV6] ❌ quoteAndSwapV6: failed all retries for mint=${outputMint}`);

  return { ok: false, reason: "SWAP_FAIL", raw: null };
}

/* -------------------------------------------------------------------------- */
/*                  autoSellTokenJupiter (SELL SIDE PIPELINE)                 */
/* -------------------------------------------------------------------------- */

export async function autoSellTokenJupiter({
  inputMint,
  outputMint,
  amount,
  slippageBps = 900,
  lpSol = null,
}) {
  LJ(
    `[jupiterV6][SELL] ▶️ autoSellTokenJupiter | in=${inputMint} → out=${outputMint} | amt=${amount} | slip=${slippageBps}`
  );

  let bestRoute = null;
  let asLegacy = false;
  let quoteAttempt = 0;

  while (quoteAttempt <= MAX_RETRIES) {
    const q = await fetchJupQuote({
      inputMint,
      outputMint,
      amount,
      slippageBps,
      lpSol,
    });

    const classification = classifyJupErrorStatus(q.status);

    if (classification === "ok" && q.bestRoute) {
      bestRoute = q.bestRoute;
      asLegacy = Boolean(q.json?.asLegacyTransaction) || false;

      LJ(
        `[jupiterV6][SELL] 💡 Quote success | outAmount=${q.bestRoute.outAmount} | try=${quoteAttempt}`
      );

      break;
    }

    if (classification === "unauthorized") {
      LJ(`[jupiterV6][SELL] ⚠️ 401 unauthorized → rotating key`);
      rotateJupKey();
    }

    if (
      classification === "ratelimit" ||
      classification === "server_error"
    ) {
      LJ(
        `[jupiterV6][SELL] 🔁 quote retry | status=${q.status} | reason=${classification} | try=${quoteAttempt}`
      );
      quoteAttempt++;
      await new Promise((r) => setTimeout(r, 150));
      continue;
    }

    LJ(
      `[jupiterV6][SELL] ❌ quote fail irreversible | status=${q.status} | class=${classification}`
    );
    return { ok: false, reason: "QUOTE_FAIL_SELL", raw: q };
  }

  if (!bestRoute) {
    LJ(
      `[jupiterV6][SELL] ❌ No SELL route after retries | mint=${inputMint}`
    );
    return { ok: false, reason: "NO_ROUTE_SELL", raw: null };
  }

  const routeInfo = extractRouteInfo(bestRoute);
  LJ(
    `[jupiterV6][SELL] 📊 RouteInfo | outAmount=${routeInfo.outAmount} | slipPct=${routeInfo.slippagePct} | impact=${routeInfo.priceImpactPct}`
  );

  if (DRY_RUN && !FORCE_REAL) {
    LJ(`[jupiterV6][SELL] 🧪 DRY_RUN active → would EXECUTE SELL (skipped)`);
    return {
      ok: true,
      dryRun: true,
      outAmount: bestRoute.outAmount,
      routeInfo,
    };
  }

  let retryIndex = 0;

  while (retryIndex <= MAX_RETRIES) {
    const result = await executeSwapPipeline({
      mint: inputMint,
      asLegacy,
      bestRoute,
      retryIndex,
    });

    if (result.ok) {
      LJ(
        `[jupiterV6][SELL] ✅ SELL confirmed | tx=${result.txid} | try=${retryIndex}`
      );
      return result;
    }

    LJ(
      `[jupiterV6][SELL] 🔁 retry SELL | reason=${result.err} | try=${retryIndex}/${MAX_RETRIES}`
    );

    retryIndex++;
    await new Promise((r) => setTimeout(r, 200));
  }

  LJ(`[jupiterV6][SELL] ❌ SELL failed all retries | mint=${inputMint}`);

  return { ok: false, reason: "SELL_FAIL", raw: null };
}

/* -------------------------------------------------------------------------- */
/*                   DEFAULT EXPORT (REQUIRED BY ALL CALLERS)                 */
/* -------------------------------------------------------------------------- */

const jupV6 = {
  quoteAndSwapV6,
  autoSellTokenJupiter,
  jupQuoteBuyBaseUnits,
};

export default jupV6;

/* -------------------------------------------------------------------------- */
/*                         TELEMETRY / SIGNATURE EXPORT                       */
/* -------------------------------------------------------------------------- */

try {
  log("[jupiterV6] ❤️  Engine loaded (PRO-only, G3 mode)");
} catch (_) {}

export const __JUP_V6_SIGNATURE__ = {
  mode: "G3_AGGRESSIVE",
  maxRetries: MAX_RETRIES,
  proOnly: true,
  dynamicHeaders: true,
  sendTxLayer: true,
  timestamp: new Date().toISOString(),
};
