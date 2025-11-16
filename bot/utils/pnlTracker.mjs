// File: bot/utils/pnlTracker.mjs
// PnL tracking + trades/holdings persistence + live estimates.
//
// Patch highlights:
// - Accepts either legacy `sellAmount` or `amountSol` when reading sells.
// - When recording a SELL, writes both `sellAmount` and `amountSol` for compatibility.
// - Adds Jupiter v6 client fallback when HTTP quote fails/is disabled.
// - Canonicalizes PNL_ONLY_DEXES using jupClient.mapOnlyDexes (with a safe fallback).
// - Safer Jupiter handling: v6 shape picker, 451 (disabled) & 429 backoff, NO_ROUTE detection,
//   optional DEX filters via env, optional intermediate/direct flags via env.
// - Fixed quote amount fallback bug (use 1 base unit if wallet has 0 balance).
// - Atomic JSON writes preserved; minor hardening & small helpers.
// - Keeps existing public API unchanged.
//
// ➕ 2025-11 Holdings Sync Bridge
// - Adds updateHoldingsFile() bridge so buys/sells automatically refresh data/holdings.json
//   using unified schema {mint,balanceRaw,balanceUi,buyPrice,timestamp,lastUpdated,...}
// - Autosell and holdings.mjs can now see live positions and trigger sells correctly.
//
// ENV knobs (optional):
//   JUP_MAX_ACCOUNTS=64
//   PNL_ONLY_DEXES="raydium,orca,meteora,pump"
//   PNL_ONLY_DIRECT=true|false
//   PNL_RESTRICT_INTERMEDIATE=true|false
//   JUP_TIMEOUT_MS / JUP_RETRIES
//   ALLOW_PUBLIC_RPC=true|false

import 'dotenv/config';

import fs from 'fs';
import path from 'path';
import { PublicKey, Keypair, Connection, clusterApiUrl } from '@solana/web3.js';

import { jFetch } from './http.mjs';
import { withJupQuotaForMint, withJupQuota, report429, jup429Hook } from './rateLimiters.mjs';
import * as rpc from './rpcRouter.mjs';
import { JUP_HEADERS, jupUrl } from './jupBase.mjs';

// Optional v6 client & dex mapper (guarded import)
let jupClientQuoteV6 = null, mapOnlyDexesV6 = null;
try {
  const mod = await import('./jupClient.mjs');
  jupClientQuoteV6 = typeof mod.quoteV6 === 'function' ? mod.quoteV6 : null;
  mapOnlyDexesV6   = typeof mod.mapOnlyDexes === 'function' ? mod.mapOnlyDexes : null;
} catch { /* optional */ }

/* ------------------------------- Paths ---------------------------------- */
const DATA_DIR      = path.resolve(process.env.PNL_DATA_DIR || './data');
const TRADES_PATH   = path.resolve(process.env.TRADES_PATH   || path.join(DATA_DIR, 'trades.json'));
const HOLDINGS_PATH = path.resolve(process.env.HOLDINGS_PATH || path.join(DATA_DIR, 'holdings.json'));

/* ----------------------------- HTTP knobs -------------------------------- */
const HTTP_TIMEOUT_MS = Number(process.env.JUP_TIMEOUT_MS || process.env.HTTP_TIMEOUT_MS || 8000);
const HTTP_RETRIES    = Math.max(0, Number(process.env.JUP_RETRIES || process.env.HTTP_RETRIES || 1));

/* ------------------------------ RPC conn --------------------------------- */
function getConn(commitment) {
  try { if (typeof rpc.getPrimaryConnection === 'function') return rpc.getPrimaryConnection(commitment); } catch(_){}
  try { if (typeof rpc.getConnection        === 'function') return rpc.getConnection(commitment); }        catch(_){}
  const allowPublic = String(process.env.ALLOW_PUBLIC_RPC ?? 'false') === 'true';
  const url = process.env.RPC_URL || (allowPublic ? clusterApiUrl('mainnet-beta') : '');
  if (!url) throw new Error('[pnlTracker] No rpc connection helper available, and ALLOW_PUBLIC_RPC not enabled.');
  return new Connection(url, commitment || 'confirmed');
}
const connection = getConn('confirmed');

/* ------------------------------ Helpers ---------------------------------- */
const WSOL = 'So11111111111111111111111111111111111111112';
function n0(v){ return Number.isFinite(Number(v)) ? Number(v) : 0; }
function lamportsToSol(x){ return n0(x) / 1e9; }

function escapeHtml(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function bold(s){ return '<b>'+escapeHtml(s)+'</b>'; }
function code(s){ return '<code>'+escapeHtml(s)+'</code>'; }
function link(u,l){ return '<a href="'+String(u).replace(/"/g,'%22')+'">'+escapeHtml(l||'solscan')+'</a>'; }
function tg(html){
  try{
    if (typeof globalThis !== 'undefined' && globalThis && typeof globalThis.sendTelegramMessage === 'function') {
      globalThis.sendTelegramMessage(html, { parse_mode: 'HTML' });
    }
  }catch(_){}
}

/* -------------------------- Jupiter prefs/env ---------------------------- */
function mapDexSlugToJupNames(slug) {
  const x = String(slug || '').toLowerCase();
  if (!x) return '';
  if (x.includes('pump'))    return 'Pump';
  if (x.includes('meteora')) return 'Meteora,Meteora DLMM';
  if (x.includes('raydium')) return 'Raydium';
  if (x.includes('orca'))    return 'Orca';
  return '';
}
function canonicalOnlyDexes(csv) {
  if (!csv) return '';
  if (mapOnlyDexesV6) return mapOnlyDexesV6(csv);
  const uniq = new Set();
  for (const part of csv.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)) {
    const mapped = mapDexSlugToJupNames(part);
    if (mapped) mapped.split(',').forEach((n) => uniq.add(n.trim()));
  }
  return Array.from(uniq).join(',');
}
const PNL_ONLY_DEXES = canonicalOnlyDexes(process.env.PNL_ONLY_DEXES || '');
const PNL_ONLY_DIRECT = String(process.env.PNL_ONLY_DIRECT ?? 'true').toLowerCase() === 'true';
const PNL_RESTRICT_INTERMEDIATE = String(process.env.PNL_RESTRICT_INTERMEDIATE ?? 'true').toLowerCase() === 'true';

function isNoRouteMsg(s = '') {
  return /NO_ROUTES_FOUND|COULD_NOT_FIND_ANY_ROUTE|Could not find any route|no[_ ]route|not tradable/i.test(String(s));
}
function pickFirstRoute(json) {
  if (!json) return null;
  if (Array.isArray(json.data)) {
    const r = json.data[0];
    if (!r) return null;
    const outAmt = Number(r.outAmount ?? 0);
    if (outAmt > 0) return r;
    return r.routePlan ? r : null;
  }
  if (
    json.inputMint &&
    (Number(json.outAmount ?? 0) > 0 || (Array.isArray(json.routePlan) && json.routePlan.length > 0))
  ) {
    return json;
  }
  return null;
}

/* ------------------------------- FS ------------------------------------- */
function ensureDir(p){ try{ fs.mkdirSync(path.dirname(p), { recursive: true }); }catch(_e){} }
function readJson(file, fallback){
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf8');
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
}
function writeJsonAtomic(file, obj, space){
  try {
    ensureDir(file);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, space || 2));
    fs.renameSync(tmp, file);
  } catch(err){
    console.error('[PNL] save '+path.basename(file)+' failed: '+err.message);
  }
}
function readTrades(){ return readJson(TRADES_PATH, []); }
function saveTrades(t){ writeJsonAtomic(TRADES_PATH, t, 2); }
function readHoldings(){ return readJson(HOLDINGS_PATH, {}); }
function saveHoldings(h){ writeJsonAtomic(HOLDINGS_PATH, h, 2); }

/* -------- holdings sync bridge -------- */
function updateHoldingsFile(mint, delta) {
  try {
    const holdings = readHoldings();
    const prev = holdings[mint] || {};
    holdings[mint] = {
      mint,
      balanceRaw: delta.balanceRaw ?? prev.balanceRaw ?? '0',
      balanceUi: delta.balanceUi ?? prev.balanceUi ?? 0,
      buyPrice: delta.buyPrice ?? prev.buyPrice ?? 0,
      symbol: delta.symbol ?? prev.symbol ?? mint,
      timestamp: delta.timestamp ?? prev.timestamp ?? Date.now(),
      lastUpdated: new Date().toISOString(),
      feeBuyLamports: delta.feeBuyLamports ?? prev.feeBuyLamports ?? null,
      feeBuySol: delta.feeBuySol ?? prev.feeBuySol ?? null,
    };
    saveHoldings(holdings);
  } catch (e) {
    console.error('[PNL] holdings sync failed', e.message);
  }
}

/* -------- owner resolver (no wallet.mjs dependency) -------- */
function resolveOwnerBase58() {
  const envPk = String(process.env.WALLET_PUBLIC_KEY || process.env.WALLET_ADDRESS || '').trim();
  if (envPk) return envPk;

  const kpPath = process.env.KEYPAIR_PATH || process.env.WALLET_PATH;
  try {
    if (kpPath && fs.existsSync(kpPath)) {
      const raw = fs.readFileSync(kpPath, 'utf8');
      const json = JSON.parse(raw);
      let secret = null;
      if (Array.isArray(json)) secret = Uint8Array.from(json);
      else if (Array.isArray(json && json.secretKey)) secret = Uint8Array.from(json.secretKey);
      else if (json && json._keypair && typeof json._keypair.secretKey === 'string')
        secret = Uint8Array.from(Buffer.from(json._keypair.secretKey, 'base64'));
      if (secret && secret.length >= 64) {
        const kp = Keypair.fromSecretKey(secret);
        return kp.publicKey.toBase58();
      }
    }
  } catch (e) { console.warn('[PNL] resolveOwnerBase58() fallback failed: '+e.message); }
  return '';
}

/* ----------------------------- Fees ------------------------------------- */
const fetchTxFeeLamports = async function(sig){
  try{
    if (!sig) return 0;
    const tx = await connection.getTransaction(sig,{maxSupportedTransactionVersion:0,commitment:'confirmed'});
    if (tx && tx.meta && typeof tx.meta.fee === 'number') return tx.meta.fee;
    return 0;
  }catch(e){
    console.error('[PNL] fee fetch fail '+sig+': '+(e && e.message ? e.message : e));
    return 0;
  }
};

const ensureFeeForTradeByTxid = async function(sig, type){
  if (!sig) return;
  const trades = readTrades();
  let idx = -1;
  for (let i = trades.length - 1; i >= 0; i--){
    const t = trades[i];
    if (t && t.txid === sig && t.type === type){ idx = i; break; }
  }
  if (idx < 0) return;
  const tr = trades[idx];
  const haveFee = (type === 'buy'  && Number.isFinite(tr && tr.feeBuyLamports)) ||
                  (type === 'sell' && Number.isFinite(tr && tr.feeSellLamports));
  if (haveFee) return;
  const fee = await fetchTxFeeLamports(sig);
  if (!fee) return;
  if (type === 'buy') tr.feeBuyLamports = fee; else tr.feeSellLamports = fee;
  tr.feeBuySol  = lamportsToSol(tr.feeBuyLamports||0);
  tr.feeSellSol = lamportsToSol(tr.feeSellLamports||0);
  if (tr.type === 'sell'){
    const gross = n0(tr.sellAmount ?? tr.amountSol) - n0(tr.buyAmount);
    const fees  = n0(tr.feeBuySol)+n0(tr.feeSellSol);
    tr.profitGross = gross;
    tr.profitNet   = gross - fees;
    tr.profit      = Number.isFinite(tr.profitNet)?tr.profitNet:tr.profitGross;
  }
  saveTrades(trades);
};

/* --------------------------- Record buy/sell ----------------------------- */
export function recordBuy({ mint, amountSol, txid, symbol, feeLamports }){
  const nowIso = new Date().toISOString();
  const feeBuySol = Number.isFinite(feeLamports) ? lamportsToSol(feeLamports) : null;
  const trade = {
    mint, type: 'buy',
    buyAmount: Number.isFinite(amountSol)?amountSol:null,
    sellAmount: null, profit: null, txid, symbol: symbol||'',
    timestamp: Date.now(), time: nowIso,
    feeBuyLamports: Number.isFinite(feeLamports)?feeLamports:null,
    feeSellLamports: null, feeBuySol: feeBuySol, feeSellSol: null,
  };
  const trades = readTrades(); trades.push(trade); saveTrades(trades);
  const holdings = readHoldings();
  holdings[mint] = {
    buyPrice: Number.isFinite(amountSol)?amountSol:0,
    buyTimestamp: Date.now(),
    txid, symbol: symbol||'',
    feeBuyLamports: Number.isFinite(feeLamports)?feeLamports:null,
    feeBuySol: feeBuySol,
  };
  saveHoldings(holdings);
  updateHoldingsFile(mint,{
    buyPrice: Number.isFinite(amountSol)?amountSol:0,
    symbol: symbol||'',
    feeBuyLamports: Number.isFinite(feeLamports)?feeLamports:null,
    feeBuySol: feeBuySol,
    balanceUi: 1,
  });
  console.log('[PNL] buy recorded '+mint+' amount '+(Number.isFinite(amountSol)?amountSol:'Unknown')+' SOL');
  if (String(process.env.PNL_TG_NOTIFY_BUY||'false')==='true'){
    tg('🟢 '+bold('Buy Recorded')+'<br>'+bold('Mint')+': '+code(mint)+'<br>'+
       bold('Amount')+': '+escapeHtml((Number.isFinite(amountSol)?amountSol:0).toFixed(6))+' SOL<br>'+
       (txid?('TX: '+link('https://solscan.io/tx/'+txid,'solscan')):'')); }
  if (!Number.isFinite(feeLamports)) ensureFeeForTradeByTxid(txid,'buy').catch(function(){});
}

export function recordSell({ mint, amountSol, txid, feeLamports }){
  const nowIso = new Date().toISOString();
  const holdings = readHoldings();
  const prev = holdings[mint] || {};
  const buyAmount  = n0(prev && prev.buyPrice);
  const feeBuySol  = n0(prev && prev.feeBuySol);
  const feeSellSol = Number.isFinite(feeLamports)?lamportsToSol(feeLamports):null;
  const sellAmt = Number.isFinite(amountSol) ? amountSol : null;
  const gross = n0(sellAmt) - buyAmount;
  const net   = (feeBuySol!=null && feeSellSol!=null) ? (gross - (feeBuySol+feeSellSol)) : null;
  const trade = {
    mint, type: 'sell', sellAmount: sellAmt, amountSol: sellAmt,
    buyAmount, profit: net!=null?net:gross, profitGross: gross, profitNet: net,
    txid, symbol: prev && prev.symbol ? prev.symbol : '',
    timestamp: Date.now(), time: nowIso,
    feeBuyLamports: Number.isFinite(prev && prev.feeBuyLamports)?prev.feeBuyLamports:null,
    feeSellLamports: Number.isFinite(feeLamports)?feeLamports:null,
    feeBuySol: feeBuySol!=null?feeBuySol:null,
    feeSellSol: feeSellSol!=null?feeSellSol:null,
  };
  const trades = readTrades(); trades.push(trade); saveTrades(trades);
  delete holdings[mint]; saveHoldings(holdings);
  updateHoldingsFile(mint,{balanceUi:0,buyPrice:0});
  console.log('[PNL] sell recorded '+mint+' amount '+(sellAmt!=null?sellAmt:'Unknown')+
              ' SOL gross '+gross.toFixed(6)+' net '+(net!=null?net.toFixed(6):'pending'));
  if (String(process.env.PNL_TG_NOTIFY_SELL||'false')==='true'){
    tg('🔴 '+bold('Sell Recorded')+'<br>'+bold('Mint')+': '+code(mint)+'<br>'+
       bold('Proceeds')+': '+escapeHtml(n0(sellAmt).toFixed(6))+' SOL<br>'+
       bold('Gross')+': '+escapeHtml(gross.toFixed(6))+' SOL'+
       (net!=null?('<br>'+bold('Net')+': '+escapeHtml(net.toFixed(6))+' SOL'):'')+
       (txid?('<br>TX: '+link('https://solscan.io/tx/'+txid,'solscan')):'')); }
  if (!(prev && Number.isFinite(prev.feeBuyLamports))) ensureFeeForTradeByTxid(prev?prev.txid:null,'buy').catch(function(){});
  if (!Number.isFinite(feeLamports)) ensureFeeForTradeByTxid(txid,'sell').catch(function(){});
}

/* ------------------------------ Getters ---------------------------------- */
export function getTrades(){
  try{
    const trades = readTrades();
    for (let i=0;i<trades.length;i++){
      const t=trades[i];
      if (t && t.type === 'sell'){
        if (t.sellAmount == null && t.amountSol != null) t.sellAmount = t.amountSol;
        const gross = n0(t.sellAmount ?? t.amountSol) - n0(t.buyAmount);
        const fees  = n0(t.feeBuySol) + n0(t.feeSellSol);
        const net   = gross - fees;
        if (!Number.isFinite(t.profitGross)) t.profitGross = gross;
        if (!Number.isFinite(t.profitNet) && (t.feeBuySol!=null || t.feeSellSol!=null)){
          t.profitNet = Number.isFinite(net) ? net : null; }
        if (t.profit == null) t.profit = t.profitNet != null ? t.profitNet : t.profitGross;
      }
    }
    return trades.sort(function(a,b){ return b.timestamp - a.timestamp; });
  }catch(_){ return []; }
}

export function getBuyRecord(mint){
  const trades = readTrades();
  for (let i=trades.length-1;i>=0;i--){
    const t=trades[i];
    if (t && t.type==='buy' && t.mint===mint) return t;
  }
  return null;
}

export function getCurrentHoldings(){
  const trades = readTrades();
  const buyMap = new Map();
  for (let i=0;i<trades.length;i++){
    const tr=trades[i];
    if (tr && tr.type==='buy') buyMap.set(tr.mint,tr);
    else if (tr && tr.type==='sell' && buyMap.has(tr.mint)) buyMap.delete(tr.mint);
  }
  return Array.from(buyMap.values());
}

/* -------- on-chain balance (base units) -------- */
async function getTokenBalanceBaseUnits(ownerPubkey, mint) {
  try {
    if (!ownerPubkey) return 0n;
    const res = await connection.getParsedTokenAccountsByOwner(
      new PublicKey(ownerPubkey),
      { mint: new PublicKey(mint) },
      'confirmed'
    );
    let total = 0n;
    for (let i=0;i<res.value.length;i++){
      const acc = res.value[i];
      const info = acc && acc.account && acc.account.data && acc.account.data.parsed && acc.account.data.parsed.info;
      const ta = info && info.tokenAmount ? info.tokenAmount : null;
      const amt = ta && ta.amount ? ta.amount : '0';
      total += BigInt(String(amt));
    }
    return total;
  } catch (e) {
    console.error('[PNL] token balance read failed for '+mint+': '+e.message);
    return 0n;
  }
}

/* -------- live holdings + PnL (route-based estimate) -------- */
export async function getLiveHoldingsWithPnL(){
  const holdings = readHoldings();
  const result = [];
  const ownerPk = resolveOwnerBase58();
  for (const mint of Object.keys(holdings)) {
    const record = holdings[mint];
    let tokenBaseUnits = 0n;
    try { tokenBaseUnits = await getTokenBalanceBaseUnits(ownerPk, mint); } catch(_){}
    let estimatedSell = null, pnl = null;
    try {
      const amountForQuote = (tokenBaseUnits > 0n ? tokenBaseUnits : 1n).toString();
      
      // 🧠 Defensive guard: prevent self-quote (inputMint === outputMint)
      if (mint === WSOL) {
        console.warn(`[PNL][DEFENSIVE] inputMint === outputMint (${mint}); skipping self-quote probe`);
        continue;
      }

      const qs = new URLSearchParams();
      qs.set('inputMint', mint);
      qs.set('outputMint', WSOL);
      qs.set('amount', amountForQuote);
      qs.set('slippageBps', '300');
      qs.set('asLegacyTransaction', 'false');
      qs.set('maxAccounts', String(Number(process.env.JUP_MAX_ACCOUNTS || 64)));
      qs.set('restrictIntermediateTokens', String(PNL_RESTRICT_INTERMEDIATE));
      qs.set('onlyDirectRoutes', String(PNL_ONLY_DIRECT));
      if (PNL_ONLY_DEXES) qs.set('onlyDexes', PNL_ONLY_DEXES);
      const url = jupUrl('/swap/v1/quote?'+qs.toString());
      const doFetch = () => jFetch(url, { headers: JUP_HEADERS, timeout: HTTP_TIMEOUT_MS, retries: HTTP_RETRIES, on429: jup429Hook });
      let res = null, data = null;
      try { res = await withJupQuotaForMint(mint, doFetch).catch(function(){return withJupQuota(doFetch);}); } catch {}
      if (res && res.ok) { data = await res.json(); }
      else if (res) {
        let body = ''; try { body = await res.text(); } catch(_){}
        if (res.status === 451) throw new Error('JUP_DISABLED');
        if (res.status === 429) { report429(15000); throw new Error('RATE_LIMIT'); }
        if ((res.status === 400 || res.status === 404) && isNoRouteMsg(body)) throw new Error('NO_ROUTE');
        throw new Error('HTTP_'+(res.status||0)+':'+String(body).slice(0,160));
      }
      if (!data && jupClientQuoteV6) {
        try {
          const alt = await jupClientQuoteV6({inputMint: mint,outputMint: WSOL,amountLamports: amountForQuote,slippageBps:300,asLegacyTransaction:false});
          data = alt || null;
        } catch (e) { const msg = String(e?.message || e); if (msg.includes('429')) report429(15000); }
      }
      const route = pickFirstRoute(data);
      if (!route) throw new Error('NO_ROUTE');
      const outAmount = route && route.outAmount ? Number(route.outAmount) : null;
      estimatedSell = outAmount ? (outAmount / 1e9) : null;
      const feeBuySol = n0(record && record.feeBuySol);
      pnl = (estimatedSell !== null)?(estimatedSell - (record && record.buyPrice ? record.buyPrice : 0) - feeBuySol):null;
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      if (msg !== 'JUP_DISABLED' && msg !== 'NO_ROUTE' && msg !== 'RATE_LIMIT' && !/^HTTP_/.test(msg)) {
        console.error('[PNL] quote for '+mint+' failed: '+msg); }
    }
    const timeHeld = record && record.buyTimestamp ? formatTimeHeld(record.buyTimestamp) : null;
    result.push({
      mint,
      buyPrice: record && record.buyPrice != null ? record.buyPrice : null,
      buyTimestamp: record && record.buyTimestamp ? record.buyTimestamp : null,
      txid: record && record.txid ? record.txid : null,
      symbol: record && record.symbol ? record.symbol : '',
      feeBuyLamports: record && record.feeBuyLamports != null ? record.feeBuyLamports : null,
      feeBuySol: record && record.feeBuySol != null ? record.feeBuySol : null,
      estimatedSell, pnl, timeHeld, tokenBaseUnits: tokenBaseUnits.toString()
    });
  }
  return result;
}

/* ------------------------- PnL summary (realized) ------------------------ */
export function getPnLSummary(){
  const trades = readTrades();
  let buys = 0, sells = 0, realizedGross = 0, realizedNet = 0;
  for (let i=0;i<trades.length;i++){
    const t = trades[i]; if (!t) continue;
    if (t.type === 'buy'){ buys += 1; continue; }
    if (t.type !== 'sell') continue; sells += 1;
    const sellAmt = (t.sellAmount != null) ? t.sellAmount : (t.amountSol != null ? t.amountSol : 0);
    const gross = n0(sellAmt) - n0(t.buyAmount);
    const fees  = n0(t.feeBuySol) + n0(t.feeSellSol);
    realizedGross += gross; realizedNet += (Number.isFinite(fees) ? (gross - fees) : gross);
  }
  const round = (x) => Number(x.toFixed(8));
  return { buys, sells, realizedGross: round(realizedGross), realizedNet: round(realizedNet) };
}

/* -------------------------------- Misc ----------------------------------- */
function formatTimeHeld(buyTimestamp){
  const seconds = Math.floor((Date.now() - buyTimestamp) / 1000);
  if (seconds < 60) return seconds+'s';
  if (seconds < 3600) return Math.floor(seconds/60)+'m';
  return Math.floor(seconds/3600)+'h';
}
