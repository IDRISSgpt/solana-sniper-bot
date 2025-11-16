// File: scripts/wsTestHelius.mjs
import WebSocket from "ws";
import dotenv from "dotenv";
dotenv.config();

const url = process.env.WEBSOCKET_RPC || process.env.RPC_WEBSOCKET || "wss://atlas-mainnet.helius-rpc.com/";

console.log("[WS] Connecting to:", url);
const ws = new WebSocket(url);

ws.on("open", () => {
  console.log("[WS] Connected. Sending test subscription...");
  ws.send(JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "logsSubscribe",
    params: [
      {
        mentions: []
      },
      { commitment: "processed" }
    ]
  }));
});

ws.on("message", (msg) => {
  console.log("[WS] message:", String(msg).slice(0, 200));
});

ws.on("error", (err) => {
  console.log("[WS] ERROR:", err);
});
