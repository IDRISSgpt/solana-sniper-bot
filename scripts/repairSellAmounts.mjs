// File: scripts/repairSellAmounts.mjs
// Purpose: Fill missing amountSol & feeLamports for SELL trades in data/trades.json
// Run:     TG_DISABLE_POLLING=true node scripts/repairSellAmounts.mjs

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PublicKey } from '@solana/web3.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const ROOT       = process.cwd();

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

function loadJsonSafe(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
function savePretty(p, obj) { const tmp = p + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(obj, null, 2)); fs.renameSync(tmp, p); }
function toStrPk(x) {
  try {
    if (!x) return null;
    if (typeof x === 'string') return x;
    if (x.toBase58) return x.toBase58();
    if (x.pubkey?.toBase58) return x.pubkey.toBase58();
    if (x.pubkey?.toString)  return x.pubkey.toString();
    if (x.toString)          return x.toString();
    return String(x);
  } catch { return null; }
}

// Pull all account keys (v0 + legacy)
function extractAllAccountKeys(tx) {
  const msg  = tx?.transaction?.message;
  const meta = tx?.meta;
  const keys = [];

  if (Array.isArray(msg?.staticAccountKeys) && msg.staticAccountKeys.length) {
    for (const k of msg.staticAccountKeys) { const s = toStrPk(k); if (s) keys.push(s); }
  }
  if (!keys.length && Array.isArray(msg?.accountKeys)) {
    for (const k of msg.accountKeys) { const s = toStrPk(k); if (s) keys.push(s); }
  }
  const la = meta?.loadedAddresses;
  if (la) {
    for (const k of (la.writable || [])) { const s = toStrPk(k); if (s) keys.push(s); }
    for (const k of (la.readonly || [])) { const s = toStrPk(k); if (s) keys.push(s); }
  }
  return keys;
}

// Retry wrapper around getTransaction, using your pooled router connection
async function getTxWithRetry(conn, sig, commitment = 'confirmed') {
  let delay = 500;
  for (let attempt = 1; attempt <= 7; attempt++) {
    try {
      const tx = await conn.getTransaction(sig, {
        maxSupportedTransactionVersion: 0,
        commitment,
      });
      return tx;
    } catch (e) {
      const msg = String(e?.message || e).toUpperCase();
      const code = e?.code || e?.response?.statusCode || '';
      const transient =
        code === 429 ||
        /429|TOO MANY REQUESTS|TIMEOUT|ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|ECONNREFUSED/.test(msg);
      if (!transient || attempt === 7) throw e;
      await sleep(delay);
      delay = Math.min(delay * 2, 5000);
    }
  }
  return null;
}

async function main() {
  const TRADES_PATH = path.join(ROOT, 'data', 'trades.json');
  const trades = loadJsonSafe(TRADES_PATH);
  if (!Array.isArray(trades)) {
    console.error('❌ trades.json missing or invalid at', TRADES_PATH);
    process.exit(1);
  }

  // Use the SAME wallet + RPC router as the bot (this avoids the “fetch failed” you saw)
  let walletPk;
  try {
    const { getKeypair } = await import(path.join(ROOT, 'bot', 'utils', 'wallet.mjs'));
    walletPk = getKeypair().publicKey;
  } catch (e) {
    console.error('[repairSellAmounts] ❌ wallet.mjs getKeypair() failed:', e?.message || e);
    process.exit(1);
  }

  let connection;
  try {
    const { getPrimaryConnection } = await import(path.join(ROOT, 'bot', 'utils', 'rpcRouter.mjs'));
    // prefer confirmed for balances; router decides actual endpoint
    connection = getPrimaryConnection('confirmed');
  } catch (e) {
    console.error('[repairSellAmounts] ❌ rpcRouter.getPrimaryConnection() failed:', e?.message || e);
    console.error('Set RPC_URL in .env and tell me if you want a direct Connection fallback.');
    process.exit(1);
  }

  const targets = trades
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => t && (t.type === 'sell' || t.side === 'SELL' || t.side === 'sell') && (t.amountSol == null));

  if (!targets.length) {
    console.log('✅ No SELL rows need repair (all have amountSol).');
    return;
  }

  // Backup before changing
  const bak = `${TRADES_PATH}.bak.${Date.now()}`;
  try { fs.copyFileSync(TRADES_PATH, bak); console.log('🗂️  Backup saved:', bak); }
  catch (e) { console.warn('⚠️ Could not write backup:', e?.message || e); }

  const walletStr = walletPk.toBase58();
  let fixed = 0, skipped = 0, failed = 0;
  let lastCall = 0;

  for (const { t } of targets) {
    const sig = t.txid || t.signature || t.sig || null;
    if (!sig || typeof sig !== 'string') { skipped++; continue; }

    // ~2 req/sec throttle
    const now = Date.now();
    const wait = Math.max(0, lastCall + 500 - now);
    if (wait) await sleep(wait);
    lastCall = Date.now();

    let tx;
    try {
      tx = await getTxWithRetry(connection, sig, 'confirmed');
    } catch (e) {
      console.warn(`⚠️  Fetch failed for ${sig}:`, e?.message || e);
      failed++;
      continue;
    }

    if (!tx || !tx.meta) {
      console.warn(`⚠️  No meta for tx ${sig}; skipping`);
      failed++;
      continue;
    }

    const keys = extractAllAccountKeys(tx);
    if (!keys.length) {
      console.warn(`⚠️  Could not read accountKeys for tx ${sig}; skipping`);
      failed++;
      continue;
    }

    const idx = keys.indexOf(walletStr);
    if (idx < 0) {
      console.warn(`⚠️  Wallet ${walletStr} not found in accountKeys for tx ${sig}; skipping`);
      failed++;
      continue;
    }

    const pre  = Number(tx.meta.preBalances?.[idx]  ?? NaN);
    const post = Number(tx.meta.postBalances?.[idx] ?? NaN);
    if (!Number.isFinite(pre) || !Number.isFinite(post)) {
      console.warn(`⚠️  pre/post balances missing for tx ${sig}; skipping`);
      failed++;
      continue;
    }

    const feeLamports  = Number(tx.meta.fee || 0);
    const netLamports  = post - pre; // proceeds - fee - misc lamport flows
    const grossLamports = netLamports + feeLamports;
    const useLamports   = grossLamports > 0 ? grossLamports : Math.max(0, netLamports);
    const amountSol     = useLamports / 1e9;

    t.amountSol   = amountSol;
    t.feeLamports = feeLamports;
    if (!t.txid && (t.signature || t.sig)) t.txid = t.signature || t.sig;
    t.repairedAt  = nowIso();
    fixed++;

    if (fixed % 10 === 0) {
      console.log(`…progress: fixed ${fixed}, failed ${failed}, skipped ${skipped}`);
      savePretty(TRADES_PATH, trades); // incremental save
    }
  }

  savePretty(TRADES_PATH, trades);
  console.log(`\n✅ Repair complete. Fixed=${fixed}  Failed=${failed}  Skipped=${skipped}`);
  console.log("   SELLs still missing amounts:");
  console.log("   node -e \"const j=require('./data/trades.json'); console.log((j||[]).filter(t=>t.type==='sell' && (t.amountSol==null)).length)\"");
  console.log("   Quick realized PnL:");
  console.log("   node -e \"const j=require('./data/trades.json'); let r=0; (j||[]).forEach(t=>{ if(t.type==='sell'&&t.amountSol!=null) r+=t.amountSol; if(t.type==='buy'&&t.amountSol!=null) r-=t.amountSol; }); console.log('Realized SOL (naive):', r.toFixed(4))\"");
}

main().catch(e => {
  console.error('❌ repairSellAmounts fatal:', e?.message || e);
  process.exit(1);
});
