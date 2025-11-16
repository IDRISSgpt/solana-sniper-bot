// File: bot/utils/jupBase.mjs
// Purpose: Jupiter Base (PRO-only) — 2025-11 Clean Rewrite (Option C)
// Architecture:
//   - PRO-only (Ultra fully removed)
//   - Deterministic swap path
//   - Zero Ultra code, zero fallback
//   - Zero header conflicts
//   - Full diagnostic logs preserved
//   - Fully compatible with autoBuyREST, autoSellREST, jupiterV6, doctor, etc.

// Import unified env layer
import {
  JUP_KEYS,
  getActiveJupTier,
  getJupHeaders,
  getJupBaseUrl,
} from "./env.mjs";

import { log } from "./logger.mjs";

const LJ = (...a) => log(...a);

/* -------------------------------------------------------------------------- */
/*                              Internal Helpers                              */
/* -------------------------------------------------------------------------- */

export function autoLegacyMintCheck(mint, lpSol = null) {
  LJ(`[jupBase] ⚙️ legacy mode OFF for ${mint} (clean mode)`);
  return false;
}

/* -------------------------------------------------------------------------- */
/*                              URL Construction                              */
/* -------------------------------------------------------------------------- */

// Build Jupiter Quote URL
// Must be fully compatible with doctor & diagnostics
export function buildQuoteUrl({
  inputMint,
  outputMint,
  amount,
  slippageBps = 900,
  asLegacy = false,
}) {
  const base = getJupBaseUrl();

  // doctor marker: '/swap/v1/quote'
  const url =
    `${base}/swap/v1/quote` +
    `?inputMint=${inputMint}` +
    `&outputMint=${outputMint}` +
    `&amount=${amount}` +
    `&swapMode=ExactIn` +
    `&slippageBps=${slippageBps}` +
    `&onlyDirectRoutes=false` +
    `&restrictIntermediateTokens=false` +
    `&maxAccounts=64` +
    (asLegacy ? `&asLegacyTransaction=true` : "");

  LJ(`[jupBase] 🔗 QuoteURL: ${url}`);
  return url;
}

// Build Jupiter Swap URL (PRO-only)
export function buildSwapUrl(asLegacy = false) {
  const base = getJupBaseUrl();

  // doctor marker: '/swap/v1/swap'
  const url = `${base}/swap/v1/swap` + (asLegacy ? `?asLegacyTransaction=true` : "");

  LJ(`[jupBase] 🔗 SwapURL: ${url}`);
  return url;
}

/* -------------------------------------------------------------------------- */
/*                             Header Application                             */
/* -------------------------------------------------------------------------- */

// Unified header builder
// All Jupiter calls MUST use this function.
export function applyJupHeaders(custom = null) {
  const headers = getJupHeaders(custom);

  const activeKey =
    typeof custom === "string"
      ? custom
      : Array.isArray(JUP_KEYS) && JUP_KEYS.length > 0
      ? JUP_KEYS[0]
      : "(none)";

  LJ(
    `[jupBase] 🧩 Headers applied | key=${String(activeKey).slice(
      0,
      6
    )} | ${Object.keys(headers).join(", ")}`
  );
  return headers;
}

/* -------------------------------------------------------------------------- */
/*                          Tier + Environment State                           */
/* -------------------------------------------------------------------------- */

export function getPrimaryTier() {
  return getActiveJupTier(); // always PRO
}

/* -------------------------------------------------------------------------- */
/*                      Logging Jupiter Environment State                     */
/* -------------------------------------------------------------------------- */

(function logInit() {
  const keyPrefix = JUP_KEYS[0]?.slice(0, 6) || "none";
  LJ(
    `[jupBase] 🧩 Loaded tier=${getActiveJupTier()} | PRO-only | activeKeyPrefix=${keyPrefix} keys=${JUP_KEYS.length}`
  );
})();

/* -------------------------------------------------------------------------- */
/*               PRO-only URL Resolver (Ultra Removed Entirely)              */
/* -------------------------------------------------------------------------- */

export function resolveJupUrl() {
  const url = getJupBaseUrl();
  LJ(`[jupBase] 🌐 Using PRO JUP base: ${url}`);
  return url;
}

/* -------------------------------------------------------------------------- */
/*                         Key Rotation for 401/429 Logic                     */
/* -------------------------------------------------------------------------- */

let _keyIndex = 0;

export function rotateJupKey() {
  _keyIndex = (_keyIndex + 1) % JUP_KEYS.length;
  const newKey = JUP_KEYS[_keyIndex];
  LJ(`[jupBase] 🔁 Rotated key → index=${_keyIndex} (${newKey.slice(0, 6)})`);
  return newKey;
}

export function getCurrentJupKey() {
  return JUP_KEYS[_keyIndex];
}

export function getHeadersWithRotation() {
  const key = getCurrentJupKey();
  return applyJupHeaders(key);
}

/* -------------------------------------------------------------------------- */
/*                         High-level Quote Builder                           */
/* -------------------------------------------------------------------------- */

export function buildQuoteRequest({
  inputMint,
  outputMint,
  amount,
  slippageBps,
  lpSol = null,
}) {
  const asLegacy = autoLegacyMintCheck(outputMint, lpSol);

  const url = buildQuoteUrl({
    inputMint,
    outputMint,
    amount,
    slippageBps,
    asLegacy,
  });

  const headers = applyJupHeaders();

  LJ(
    `[jupBase] 📥 QuoteRequest | mint=${outputMint} | amount=${amount} | slip=${slippageBps} | asLegacy=${asLegacy}`
  );

  return { url, headers, asLegacy };
}

/* -------------------------------------------------------------------------- */
/*                        High-level Swap Request Builder                     */
/* -------------------------------------------------------------------------- */

export function buildSwapRequest({ asLegacy = false } = {}) {
  const url = buildSwapUrl(asLegacy);
  const headers = applyJupHeaders();

  LJ(
    `[jupBase] 📤 SwapRequest | fallback=false | asLegacy=${asLegacy} | url=${url}`
  );

  return { url, headers };
}

/* -------------------------------------------------------------------------- */
/*                      JSON Error Formatting / Response Safe                 */
/* -------------------------------------------------------------------------- */

export function safeJsonParse(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    LJ(`[jupBase] ⚠️ JSON parse error: ${e}`);
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/*                              Validation Helpers                            */
/* -------------------------------------------------------------------------- */

export function validateQuoteResponse(obj) {
  if (!obj) return { ok: false, reason: "NO_OBJ" };
  if (!Array.isArray(obj.data) || obj.data.length === 0)
    return { ok: false, reason: "NO_ROUTES" };
  return { ok: true };
}

export function extractBestRoute(obj) {
  try {
    if (!obj) return null;

    if (Array.isArray(obj.data) && obj.data.length > 0)
      return obj.data[0];

    if (Array.isArray(obj.routes) && obj.routes.length > 0)
      return obj.routes[0];

    if (obj.bestRoute) return obj.bestRoute;

    if (obj.route) return obj.route;

    if (obj.data?.[0]?.routes?.[0])
      return obj.data[0].routes[0];

    if (obj.data?.routes?.[0])
      return obj.data.routes[0];

    if (
      obj.outAmount ||
      obj.out_amount ||
      obj.amountOut ||
      obj.amount_out ||
      obj.priceImpactPct
    ) {
      return obj;
    }

    return null;
  } catch (e) {
    LJ(`[jupBase] ⚠️ extractBestRoute error: ${e}`);
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/*                PRO-only Error Classification (Ultra Removed)              */
/* -------------------------------------------------------------------------- */

export function classifyJupErrorStatus(status) {
  if (!status) return "unknown";

  if (status === 401) return "unauthorized";
  if (status === 429) return "ratelimit";
  if (status >= 500) return "server_error";
  if (status >= 400) return "client_error";

  return "ok";
}

/* -------------------------------------------------------------------------- */
/*                   Pretty-printers for Debugging and Doctor                 */
/* -------------------------------------------------------------------------- */

export function logQuoteResult(mint, status, bestRoute) {
  try {
    const outAmt = bestRoute?.outAmount || "n/a";
    LJ(
      `[jupBase] 📈 QuoteResult | mint=${mint} | status=${status} | outAmount=${outAmt}`
    );
  } catch (e) {
    LJ(`[jupBase] ⚠️ logQuoteResult error: ${e}`);
  }
}

export function logSwapAttempt({ mint, asLegacy }) {
  LJ(
    `[jupBase] 🔄 SwapAttempt | mint=${mint} | asLegacy=${asLegacy}`
  );
}

/* -------------------------------------------------------------------------- */
/*                       Utility: URL + Header Debug Dump                     */
/* -------------------------------------------------------------------------- */

export function debugDump(url, headers, tag = "REQ") {
  try {
    LJ(`[jupBase][${tag}] URL: ${url}`);
    LJ(`[jupBase][${tag}] Headers: ${JSON.stringify(headers)}`);
  } catch (e) {
    LJ(`[jupBase][${tag}] ⚠️ debugDump error: ${e}`);
  }
}

/* -------------------------------------------------------------------------- */
/*               Combined High-Level Builder Used by jupiterV6                */
/* -------------------------------------------------------------------------- */

export function buildFullQuotePackage({
  inputMint,
  outputMint,
  amount,
  slippageBps = 900,
  lpSol = null,
}) {
  const { url, headers, asLegacy } = buildQuoteRequest({
    inputMint,
    outputMint,
    amount,
    slippageBps,
    lpSol,
  });

  debugDump(url, headers, "QUOTE");

  return { url, headers, asLegacy };
}

export function buildFullSwapPackage({ asLegacy = false } = {}) {
  const { url, headers } = buildSwapRequest({ asLegacy });

  debugDump(url, headers, "SWAP");

  return { url, headers };
}

/* -------------------------------------------------------------------------- */
/*                            Telemetry + Info Logs                           */
/* -------------------------------------------------------------------------- */

export function logJupInitSummary() {
  try {
    LJ(
      `[jupBase] 🧩 Summary: tier=${getPrimaryTier()} | keys=${JUP_KEYS.length} | primary=${JUP_KEYS[0].slice(
        0,
        6
      )}`
    );
  } catch (e) {
    LJ(`[jupBase] ⚠️ logJupInitSummary error: ${e}`);
  }
}

// Auto-run
logJupInitSummary();

/* -------------------------------------------------------------------------- */
/*                        Small Tools for Swap/Quote Data                     */
/* -------------------------------------------------------------------------- */

export function extractRouteInfo(route) {
  if (!route) return { outAmount: null, slippagePct: null, priceImpactPct: null };

  const outAmount = route.outAmount ?? null;
  const slippagePct = route.slippageBps ? route.slippageBps / 100 : null;
  const priceImpactPct = route.priceImpactPct ?? null;

  return { outAmount, slippagePct, priceImpactPct };
}

/* -------------------------------------------------------------------------- */
/*               Combined Error Helper: Format Full Error Object              */
/* -------------------------------------------------------------------------- */

export function formatJupError({ status, bodyText, url }) {
  return {
    status,
    body: safeJsonParse(bodyText),
    url,
  };
}

/* -------------------------------------------------------------------------- */
/*                     Legacy Compatibility (2025-11-14)                      */
/* -------------------------------------------------------------------------- */

export const makeJupHeaders = applyJupHeaders;
export const JUP_HEADERS = getJupHeaders();
export const jupUrl = getJupBaseUrl();
export function jupTier() {
  return getActiveJupTier();
}
export const JUP_BASE_URL = getJupBaseUrl();

/* -------------------------------------------------------------------------- */
/*                     Default Export (required by user code)                 */
/* -------------------------------------------------------------------------- */

const jupBase = {
  autoLegacyMintCheck,
  buildQuoteUrl,
  buildSwapUrl,
  buildQuoteRequest,
  buildSwapRequest,
  buildFullQuotePackage,
  buildFullSwapPackage,
  applyJupHeaders,
  rotateJupKey,
  getCurrentJupKey,
  getHeadersWithRotation,
  resolveJupUrl,
  classifyJupErrorStatus,
  safeJsonParse,
  validateQuoteResponse,
  extractBestRoute,
  logQuoteResult,
  logSwapAttempt,
  debugDump,
  extractRouteInfo,
  formatJupError,
  logJupInitSummary,
  getPrimaryTier,
};

export default jupBase;
