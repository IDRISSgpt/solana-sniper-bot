// File: scripts/test-quicknode-ws.mjs
import WebSocket from "ws";

const WS_URL =
  "wss://warmhearted-quick-flower.solana-mainnet.quiknode.pro/90ba1bef1425f86694ffbb45e45a751087218245/";

console.log("🔌 Connecting to QuickNode WS…");
const ws = new WebSocket(WS_URL);

ws.on("open", () => {
  console.log("✅ Connected. Subscribing to slot notifications…");
  // lightweight stream of recent slot numbers
  ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "slotSubscribe" }));
});

ws.on("message", (msg) => {
  const data = JSON.parse(msg.toString());
  if (data.method === "slotNotification")
    console.log("🟢 Slot:", data.params.result.slot);
});

ws.on("close", (c, r) =>
  console.log("❌ Closed", c, r.toString() || "(no reason)")
);
ws.on("error", (e) => console.error("⚠️ Error:", e.message));
