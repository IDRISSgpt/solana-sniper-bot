// File: scripts/testJupRate.mjs
// Purpose: Stress-test Jupiter /swap/v1/quote across configured API keys and detect silent throttling.
// Usage: DRY_RUN=1 node -r dotenv/config scripts/testJupRate.mjs
// Reads: JUP_KEYS (comma separated) or JUP_API_KEY or JUP_KEYS_RAW

import dotenv from "dotenv";
dotenv.config();

const DEFAULT_TEST_URL =
  "https://api.jup.ag/swap/v1/quote?inputMint=So11111111111111111111111111111111111111112&outputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&amount=1000000&swapMode=ExactIn&onlyDirectRoutes=false&restrictIntermediateTokens=false&maxAccounts=64";

function getKeysFromEnv() {
  const raw = process.env.JUP_KEYS || process.env.JUP_KEYS_RAW || "";
  const arr = raw
    .split(",")
    .map((s) => (s || "").trim())
    .filter(Boolean);
  if (arr.length) return arr;

  const single = process.env.JUP_API_KEY || process.env.JUP_KEY;
  if (single && String(single).trim()) return [String(single).trim()];

  return [];
}

const API_KEYS = getKeysFromEnv();
const TEST_URL = process.env.TEST_JUP_URL || DEFAULT_TEST_URL;
const REQUESTS_PER_KEY = Number(process.env.TEST_JUP_COUNT ?? 20);
const CONCURRENCY = Number(process.env.TEST_JUP_CONCURRENCY ?? 4); // how many parallel fetches per key loop
const PAUSE_MS = Number(process.env.TEST_JUP_PAUSE_MS ?? 150); // pause between requests
const SHOW_BODY_CHARS = Number(process.env.TEST_JUP_BODY_CHARS ?? 160);

if (!API_KEYS.length) {
  console.error(
    "No Jupiter API keys found. Set JUP_KEYS (comma-separated) or JUP_API_KEY in .env."
  );
  process.exit(0);
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function doRequest(url, key, idx) {
  const headers = { accept: "application/json" };
  if (key) headers["x-api-key"] = key;
  const t0 = Date.now();
  try {
    const res = await fetch(url, { headers });
    const dt = Date.now() - t0;
    const status = res.status;
    let bodySnippet = "";
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      bodySnippet = txt ? txt.slice(0, SHOW_BODY_CHARS) : "";
    }
    return { ok: res.ok, status, timeMs: dt, bodySnippet };
  } catch (err) {
    return { ok: false, status: "ERR", timeMs: Date.now() - t0, bodySnippet: String(err.message) };
  }
}

async function testKey(key, label) {
  console.log(`\n--- Testing key ${label} (${key ? key.slice(0, 8) : "no-key"}) → ${REQUESTS_PER_KEY} requests ---`);
  const results = [];
  let success = 0;
  let failure = 0;
  let httpCounts = {};

  for (let i = 0; i < REQUESTS_PER_KEY; i++) {
    // allow small concurrency window by batching
    const promises = [];
    for (let p = 0; p < CONCURRENCY && i < REQUESTS_PER_KEY; p++, i++) {
      promises.push(doRequest(TEST_URL, key, i + 1));
    }
    // adjust because for-loop advanced i already; push results from these promises
    const batch = await Promise.all(promises);
    for (const r of batch) {
      results.push(r);
      const code = String(r.status);
      httpCounts[code] = (httpCounts[code] || 0) + 1;
      if (r.ok && r.status === 200) success++;
      else failure++;
      const timeLog = `${r.timeMs}ms`;
      if (r.ok && r.status === 200) {
        console.log(`[OK]   status=200 time=${timeLog}`);
      } else if (r.status === "ERR") {
        console.log(`[ERR]  status=ERR time=${timeLog} body=${r.bodySnippet}`);
      } else {
        console.log(`[BAD]  status=${r.status} time=${timeLog} body=${r.bodySnippet}`);
      }
    }
    // small pause between batches
    await sleep(PAUSE_MS);
  }

  // compute stats
  const times = results.map((r) => r.timeMs).filter((t) => typeof t === "number");
  const avg = times.length ? (times.reduce((a, b) => a + b, 0) / times.length) : 0;
  const min = times.length ? Math.min(...times) : 0;
  const max = times.length ? Math.max(...times) : 0;

  console.log(`\nSummary for ${label} (${key ? key.slice(0, 8) : "no-key"}):`);
  console.log(`  total requests: ${results.length}`);
  console.log(`  success 200: ${success}`);
  console.log(`  failures (non-200 or errors): ${failure}`);
  console.log(`  http codes: ${Object.entries(httpCounts).map(([c, n]) => `${c}=${n}`).join(" ")}`);
  console.log(`  times: avg=${Math.round(avg)}ms min=${min}ms max=${max}ms`);
  // quick heuristic if throttling
  const throttled = httpCounts["429"] || httpCounts["400"] || httpCounts["403"];
  if (throttled) {
    console.log("  -> Warning: received 400/403/429 responses. Possible throttling or request shape issues.");
  } else {
    console.log("  -> No obvious throttling observed for this key.");
  }
  return { keyLabel: label, success, failure, httpCounts, avg, min, max };
}

(async () => {
  console.log("=== Jupiter Rate Test ===");
  const allResults = [];
  for (let i = 0; i < API_KEYS.length; i++) {
    const key = API_KEYS[i];
    const label = `K${i + 1}`;
    const res = await testKey(key, label);
    allResults.push(res);
    // short delay between keys to avoid cross-key interference
    await sleep(500);
  }

  console.log("\n=== Aggregate ===");
  for (const r of allResults) {
    console.log(
      `${r.keyLabel} | ok=${r.success} fail=${r.failure} codes=${Object.entries(r.httpCounts)
        .map(([c, n]) => `${c}:${n}`)
        .join(", ")} avg=${Math.round(r.avg)}ms`
    );
  }
  console.log("\nDone.");
  process.exit(0);
})();
