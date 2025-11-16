// File: bot/utils/env.mjs
// Purpose: Unified environment + Jupiter key/tier management (2025-11 Patch A1)
// Notes:
// - Keeps ALL prior logging style
// - Reads user's .env unchanged
// - Reorders JUP_KEYS internally so Key #2 is primary
// - Pro-first, Ultra-fallback architecture
// - Single source of truth for: JUP_KEYS, ACTIVE_KEY, TIER, HEADERS
// - No header conflicts with jupBase or jupiterV6
// - Compatible with: doctor, rateLimiters, autoBuy, autoSell, routeObserver

import dotenv from "dotenv";
dotenv.config();

import { log } from "./logger.mjs";

const LJ = (...a) => log(...a);

/* -------------------------------------------------------------------------- */
/*                        Load & Normalize Environment                        */
/* -------------------------------------------------------------------------- */

export const NODE_ENV = process.env.NODE_ENV || "production";
export const DRY_RUN = String(process.env.DRY_RUN || "").toLowerCase() === "true";
export const FORCE_REAL = String(process.env.FORCE_REAL || "").toLowerCase() === "true";

export const WALLET_PATH = process.env.WALLET_PATH || process.env.KEYPAIR_PATH || "";
export const WALLET_ADDRESS = process.env.WALLET_ADDRESS || "";
export const APP_ROOT = process.env.APP_ROOT || process.cwd();

/* -------------------------------------------------------------------------- */
/*                           Jupiter Key Management                           */
/* -------------------------------------------------------------------------- */

function parseKeys(raw) {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 10);
}

// Load keys *exactly as they exist* in .env
const rawPrimary = process.env.JUP_API_KEY?.trim();
const rawList = parseKeys(process.env.JUP_API_KEYS);

// Merge them, making sure no duplicates
let combined = [];
if (rawPrimary) combined.push(rawPrimary);
for (const k of rawList) if (!combined.includes(k)) combined.push(k);

// Now reorder them INTERNALLY so Key #2 becomes PRIMARY
// Key #2 = the second key in user's original JUP_API_KEYS list
// Example order you requested: [522234..., 51335c..., 7a3c58...]
let ordered = [...combined];

// Reordering logic:
// 1. Find key2 = second key in the original raw list
// 2. Find key3 = third key
// 3. Then original primary (rawPrimary)
if (rawList.length >= 2) {
  const key2 = rawList[1];           // your chosen primary
  const key3 = rawList[2] || null;   // your secondary
  const key1 = rawPrimary || null;   // original primary, now tertiary

  ordered = [];
  if (key2) ordered.push(key2);
  if (key3 && key3 !== key2) ordered.push(key3);
  if (key1 && key1 !== key2 && key1 !== key3) ordered.push(key1);

  // Add any remaining keys safely
  for (const k of combined) {
    if (!ordered.includes(k)) ordered.push(k);
  }
}

// ✅ Force all keys to be strings
ordered = ordered.map(k => String(k));

// Final sanitized list
export const JUP_KEYS = ordered;

// Log exactly like your style
LJ(`[env] 🔑 JUP_KEYS loaded (${JUP_KEYS.length}) → [${JUP_KEYS.map((k) => k.slice(0, 6)).join(", ")}]`);

/* -------------------------------------------------------------------------- */
/*                             Jupiter Tier (A1)                              */
/* -------------------------------------------------------------------------- */

// A1 Logic:
// - Always start with PRO
// - If PRO returns 429/503 -> fallback to ULTRA
// - Both use same active API key
export function getActiveJupTier() {
  // Always advertise PRO tier for initial quote/swap
  const tier = "PRO";
  LJ(`[env] 🌐 Active Jupiter tier: ${tier} | base=https://api.jup.ag`);
  return tier;
}

/* -------------------------------------------------------------------------- */
/*                     Provide unified header for Jupiter                     */
/* -------------------------------------------------------------------------- */

export function getJupHeaders(activeKeyOverride = null) {
  const key = String(activeKeyOverride || JUP_KEYS[0] || "").trim();
  return {
    "x-api-key": key,
    "Content-Type": "application/json",
    Accept: "*/*",
  };
}

/* -------------------------------------------------------------------------- */
/*                     Compatibility shim: buildJupHeaders                    */
/* -------------------------------------------------------------------------- */

export function buildJupHeaders(activeKeyOverride = null) {
  // jupBase and jupiterV6 both expect buildJupHeaders()
  // This keeps perfect backward compatibility
  return getJupHeaders(activeKeyOverride);
}

/* -------------------------------------------------------------------------- */
/*                       Provide unified base URL selectors                   */
/* -------------------------------------------------------------------------- */

export function getJupBaseUrl() {
  // PRO-first, Ultra fallback
  return "https://api.jup.ag";
}

export function getJupUltraUrl() {
  // fallback Ultra endpoint
  return "https://api.jup.ag/ultra";
}

/* -------------------------------------------------------------------------- */
/*                        Export DRY_RUN + FORCE_REAL                         */
/* -------------------------------------------------------------------------- */

export const ENV = {
  NODE_ENV,
  DRY_RUN,
  FORCE_REAL,
  WALLET_PATH,
  WALLET_ADDRESS,
  APP_ROOT,
  JUP_KEYS,
  getActiveJupTier,
  getJupHeaders,
  buildJupHeaders,   // <-- REQUIRED for jupBase + jupiterV6
  getJupBaseUrl,
  getJupUltraUrl,
};

export default ENV;
