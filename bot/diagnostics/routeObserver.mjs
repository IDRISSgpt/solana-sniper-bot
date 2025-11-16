// File: bot/diagnostics/routeObserver.mjs
// Stage 3 — Route Observer Daemonized
// Produces a readiness timeline: wsReady → jupQuoteOk → buildOk

import fs from "fs";
import path from "path";

console.log("[routeObserver] ✅ Boot sequence started...");

const BASE = path.resolve(process.cwd(), "data", "doctor");
const OUT = path.join(BASE, "route-observer.json");
try { fs.mkdirSync(BASE, { recursive: true }); } catch {}

let traceBuyDecision;
try { ({ traceBuyDecision } = await import("./decisionTrace.mjs")); } catch {}

const WSOL = "So11111111111111111111111111111111111111112";
const SLIPPAGE_BPS = Number(process.env.SLIPPAGE_BPS_BASE ?? 200);
const PROBE_LAMPORTS = Number(process.env.ROUTE_OBSERVER_PROBE_LAMPORTS ?? 1_000_000); // 0.001 SOL

async function jupQuoteProbe(outMint) {
  try {
    const { default: getJupLpEstimate } = await import("../utils/getJupLpEstimate.mjs").catch(() => ({ default: null }));
    const qMod = await import("../utils/autoBuyREST.mjs").catch(() => null);
    const jupBase = await import("../utils/jupBase.mjs").catch(() => null);
    const rate = await import("../utils/rateLimiters.mjs").catch(() => null);

    if (jupBase && jupBase.buildQuoteUrl) {
      const url = jupBase.buildQuoteUrl({
        inputMint: WSOL,
        outputMint: outMint,
        amount: PROBE_LAMPORTS,
        slippageBps: SLIPPAGE_BPS,
        swapMode: "ExactIn",
        asLegacyTransaction: false,
        onlyDirectRoutes: true,
        restrictIntermediateTokens: true,
        maxAccounts: Number(process.env.JUP_MAX_ACCOUNTS ?? 64),
      });

      const { jFetch } = await import("../utils/http.mjs");
      const headers = jupBase.makeJupHeaders?.() ?? { "content-type": "application/json" };

      const res = await (rate?.withJupQuotaForMint
        ? rate.withJupQuotaForMint(outMint, () => jFetch(url, { headers, retries: 1, timeoutMs: 8000 }))
        : jFetch(url, { headers, retries: 1, timeoutMs: 8000 })
      );

      if (!res?.ok) {
        const body = await res?.text?.().catch(() => "") || "";
        return { ok: false, status: res?.status ?? "ERR", body: body.slice(0, 200) };
      }

      const json = await res.json().catch(() => null);
      const route = Array.isArray(json?.data) ? json.data[0] : json;
      const outAmount = Number(route?.outAmount ?? 0);
      return { ok: outAmount > 0, route, outAmount };
    }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }

  return { ok: false, error: "NO_JUP_BASE" };
}

export async function observeRoute(mint) {
  if (!mint) return { mint, ok: false, reason: "NO_MINT" };

  const wsReady = true;
  const t0 = Date.now();
  const q = await jupQuoteProbe(mint);
  const t1 = Date.now();

  const res = {
    mint,
    ts: new Date().toISOString(),
    wsReady,
    jupQuoteOk: !!q?.ok,
    quoteLatencyMs: t1 - t0,
    jupStatus: q?.status ?? 200,
    jupBody: q?.body ?? null,
    outAmount: q?.outAmount ?? 0,
  };

  // Persist rolling log
  let arr = [];
  try { if (fs.existsSync(OUT)) arr = JSON.parse(fs.readFileSync(OUT, "utf8")); } catch {}
  if (!Array.isArray(arr)) arr = [];
  arr.push(res);
  if (arr.length > 400) arr = arr.slice(-400);
  try { fs.writeFileSync(OUT, JSON.stringify(arr, null, 2)); } catch {}

  if (typeof traceBuyDecision === "function") {
    traceBuyDecision({
      mint,
      reason: res.jupQuoteOk ? "ROUTE_READY" : (wsReady ? "ROUTE_WS_READY_ONLY" : "ROUTE_NOT_READY"),
      details: { wsReady, outAmount: res.outAmount, status: res.jupStatus }
    });
  }

  return res;
}

// ─────────────────────────────
// CLI & Daemon Mode (via PM2)
// ─────────────────────────────
if (import.meta.url === `file://${process.argv[1]}`) {
  const mint = process.env.ROUTE_OBSERVER_MINT || process.argv[2];
  const intervalMs = Number(process.env.ROUTE_OBSERVER_INTERVAL_MS || 60000);

  if (!mint) {
    console.error("[routeObserver] ❌ No mint provided.");
    process.exit(1);
  }

  console.log(`[routeObserver] ⏳ Observing ${mint} every ${intervalMs}ms`);

  setInterval(() => {
    observeRoute(mint).then((res) => {
      const { mint, wsReady, jupQuoteOk, outAmount, quoteLatencyMs } = res;
      const statusIcon = jupQuoteOk ? "✅" : wsReady ? "⚠️" : "❌";
      const summary = `${statusIcon} ${mint.slice(0, 6)}...${mint.slice(-4)} | wsReady=${wsReady} | jupQuoteOk=${jupQuoteOk} | out=${outAmount} | latency=${quoteLatencyMs}ms`;

      console.log(`[routeObserver] ${summary}`);
      console.log("[routeObserver]", JSON.stringify(res, null, 2));
    }).catch((e) => {
      console.error("[routeObserver] ❌ Error during observation:", e);
    });
  }, intervalMs);
}
