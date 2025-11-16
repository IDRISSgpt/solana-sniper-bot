// File: scripts/debugJupHeader.mjs
// Purpose: Print exactly what header + key the bot is actually using,
//          so we can diagnose the 401 Unauthorized problem.

import dotenv from "dotenv";
dotenv.config();

import {
  JUP_KEYS,
  getJupHeaders,
  buildJupHeaders,
  getActiveJupTier,
  getJupBaseUrl,
} from "../bot/utils/env.mjs";

console.log("===============================================");
console.log("      Jupiter Header / Key Debug Probe");
console.log("===============================================");

try {
  const activeKey = JUP_KEYS[0];
  const tier = getActiveJupTier();
  const url = getJupBaseUrl();
  const headers = buildJupHeaders();

  console.log("\nLoaded JUP_KEYS:", JUP_KEYS);
  console.log("Active Key:", activeKey);
  console.log("Active Tier:", tier);
  console.log("Base URL:", url);

  console.log("\nHeaders Returned by buildJupHeaders():\n", headers);

  // Debug for hidden characters
  console.log("\nRaw Key Character Codes:");
  for (let i = 0; i < activeKey.length; i++) {
    console.log(i, activeKey[i], activeKey.charCodeAt(i));
  }

  console.log("\nIf any charCodeAt is 32 (space) or 10 (newline), the key is corrupted.");
  console.log("===============================================");
} catch (err) {
  console.error("❌ Error running debug probe:", err);
  console.log("Stack:", err.stack);
}
