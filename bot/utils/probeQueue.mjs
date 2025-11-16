// File: bot/utils/probeQueue.mjs
import fs from "fs";
import path from "path";

const DATA_DIR = process.env.DATA_DIR || "./data";
const QUEUE_FILE = path.join(DATA_DIR, "probeBuys.json");

export function loadProbeQueue() {
  try { return JSON.parse(fs.readFileSync(QUEUE_FILE, "utf8")); }
  catch { return []; }
}

export function saveProbeQueue(arr) {
  try { fs.writeFileSync(QUEUE_FILE, JSON.stringify(arr, null, 2)); }
  catch {}
}

export async function appendProbeBuy({ mint, amountLamports }) {
  const q = loadProbeQueue();
  q.push({ mint, amountLamports, ts: Date.now() });
  saveProbeQueue(q);
}
