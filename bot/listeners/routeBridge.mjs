// File: bot/listeners/routeBridge.mjs
import fs from "fs";
import path from "path";
import { handleMint } from "../trading/handleMint.mjs";

(async () => {
  const ENABLE_BRIDGE = String(process.env.MINT_ROUTE_BRIDGE ?? "true") === "true";
  const AUTO_TRIGGER  = String(process.env.MINT_ROUTE_AUTOTRIGGER ?? "true") === "true";
  console.log(`[routeBridge] 🧩 ENABLE_BRIDGE=${ENABLE_BRIDGE} | AUTO_TRIGGER=${AUTO_TRIGGER}`);

  if (!ENABLE_BRIDGE) {
    console.log("[routeBridge] ⚠️ disabled via env");
    return;
  }

  // Wait for EventBus to appear
  let retries = 0;
  while (!(globalThis._wsLiqEventBus instanceof EventTarget) && retries < 30) {
    retries++;
    console.log(`[routeBridge] waiting for _wsLiqEventBus... (${retries})`);
    await new Promise(r => setTimeout(r, 1000));
  }

  if (!(globalThis._wsLiqEventBus instanceof EventTarget)) {
    console.error("[routeBridge] ❌ _wsLiqEventBus never appeared — inactive");
    return;
  }

  console.log("[routeBridge] ✅ _wsLiqEventBus detected — bridge active");

  globalThis._wsLiqEventBus.addEventListener("route-ready", async (ev) => {
    const { mint, dex } = ev.detail || {};
    if (!mint) return;

    const msg = `[routeBridge] 📡 route-ready for ${mint} via ${dex || "unknown"}`;
    console.log(msg);
    fs.appendFileSync(
      path.resolve(process.cwd(), "data", "mintDebug.log"),
      `[${new Date().toISOString()}] ${msg}\n`
    );

    if (!AUTO_TRIGGER) return;

    try {
      console.log(`[routeBridge] 🚀 auto-trigger handleMint(${mint})`);
      await handleMint(mint);
    } catch (err) {
      const emsg = `[routeBridge] ⚠️ handleMint(${mint}) error: ${err.message}`;
      console.error(emsg);
      fs.appendFileSync(
        path.resolve(process.cwd(), "data", "mintDebug.log"),
        `[${new Date().toISOString()}] ${emsg}\n`
      );
    }
  });
})();
