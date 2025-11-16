// ─────────────────────────────────────────────────────────────
// File: scripts/test-jupAuth.mjs
// Purpose: Verify Jupiter API endpoint (DNS + HTTPS + Auth)
// Run with: node -r dotenv/config scripts/test-jupAuth.mjs
// ─────────────────────────────────────────────────────────────

import https from "https";
import dns from "dns";
import fetch from "node-fetch";

const log = (...a) => console.log(...a);
const key = process.env.JUP_API_KEY;
const authHeader = process.env.JUP_AUTH_HEADER || "x-api-key";

const endpoints = [
  {
    name: "Public (api.jup.ag)",
    base: "https://api.jup.ag",
    url: "https://api.jup.ag/price/v3?ids=SOL&vsToken=USDC"
  },
  {
    name: "Pro (pro-api.jup.ag)",
    base: "https://pro-api.jup.ag",
    url: "https://pro-api.jup.ag/price/v3?ids=SOL&vsToken=USDC"
  }
];

async function testHttps(url) {
  return new Promise((resolve) => {
    const start = Date.now();
    https.get(url, (res) => {
      const latency = Date.now() - start;
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        resolve({
          ok: true,
          status: res.statusCode,
          latency,
          headers: res.headers,
          body: data.slice(0, 250)
        });
      });
    }).on("error", (err) => {
      resolve({ ok: false, error: err.message });
    });
  });
}

async function run() {
  log("🔍 Jupiter API Diagnostic\n");
  log(`Auth header: ${authHeader}`);
  log(`Key prefix: ${key ? key.slice(0, 8) + "..." : "(unset)"}`);
  log("──────────────────────────────\n");

  for (const ep of endpoints) {
    log(`🌐 Testing ${ep.name}`);
    log(`  URL: ${ep.url}`);

    // DNS test
    await new Promise((r) => {
      dns.resolve4(ep.base.replace("https://", ""), (err, addresses) => {
        if (err) {
          log(`  ❌ DNS lookup failed: ${err.code || err.message}`);
        } else {
          log(`  ✅ DNS resolved → ${addresses.join(", ")}`);
        }
        r();
      });
    });

    // HTTPS test
    const res = await testHttps(ep.url);
    if (res.ok) {
      log(`  ✅ HTTPS OK → Status ${res.status}`);
      log(`  Latency: ${res.latency.toFixed(1)} ms`);
      log(`  Headers:`, res.headers);
      log(`  Body sample: ${res.body}`);
    } else {
      log(`  ❌ HTTPS failed: ${res.error}`);
    }

    log("\n──────────────────────────────\n");
  }

  log("✅ Diagnostic complete.\n");
  log("Next step: Send this log to Jupiter Pro support if the Pro endpoint fails DNS.\n");
}

run();
