#!/usr/bin/env node
/**
 * ULTRA-MIN QUOTE v3
 * Single-file replacement for scripts/jupQuote.mjs
 *
 * Usage:
 *   node scripts/jupQuote.mjs WSOL USDC 0.02
 *   node scripts/jupQuote.mjs <MINT> WSOL 10000 --raw
 *
 * Behavior:
 *  - tries multiple Jupiter endpoints and falls back POST->GET on 405
 *  - token-list fetch with small cache
 *  - Rate-limit aware (honors Retry-After)
 *  - Supports --raw and --debug
 */

import 'dotenv/config';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';

const WSOL   = 'So11111111111111111111111111111111111111112';
const USDC   = 'EPjFWdd5AufqSSqeM2qN1xzybAPWk4Md3iu4JwxsrBo';
const USDC22 = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const USDT   = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const JUP    = 'JUP4Fb2cqiRUca6DcALRuwQnx3h6vu4Q2sxkKXo1Bk';
const BONK   = 'DezXAZ8z7PzsZ91qCELJwgxuc5Rpy5VQ8xPCKqNEr9n';

const SYMBOLS = {
  WSOL:   { mint: WSOL,   decimals: 9, symbol: 'SOL' },
  USDC:   { mint: USDC,   decimals: 6, symbol: 'USDC' },
  USDC22: { mint: USDC22, decimals: 6, symbol: 'USDC22' },
  USDT:   { mint: USDT,   decimals: 6, symbol: 'USDT' },
  JUP:    { mint: JUP,    decimals: 6, symbol: 'JUP' },
  BONK:   { mint: BONK,   decimals: 5, symbol: 'BONK' },
};

function toMint(s){ const k=(s||'').toUpperCase(); return SYMBOLS[k]?.mint || s; }
function toDecimals(s){ const k=(s||'').toUpperCase(); return SYMBOLS[k]?.decimals ?? 9; }
function toSymbolFromMint(mint){
  for(const k of Object.keys(SYMBOLS)) if(SYMBOLS[k].mint===mint) return SYMBOLS[k].symbol;
  return null;
}
function fmt(n,d){ return (Number(n)/10**d).toLocaleString(undefined,{maximumFractionDigits:6}); }

const JUP_BASE = 'https://quote-api.jup.ag';
const TOKEN_LIST_URLS = [
  `${JUP_BASE}/v1/tokens`,
  `${JUP_BASE}/tokens`,          // try alternate paths if API changed
];

const TOKEN_CACHE_PATH = path.join(os.tmpdir(), 'jup_token_list_cache.json');
const TOKEN_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

const argv = process.argv.slice(2);
const debug = argv.includes('--debug');
const rawFlag = argv.includes('--raw');

const args = argv.filter(a => a !== '--debug' && a !== '--raw');

const fromArg = args[0] || 'WSOL';
const toArg   = args[1] || 'USDC';
let amtArg   = args[2] ?? '0.02';

if (!rawFlag) {
  amtArg = Number(amtArg || '0');
  if (Number.isNaN(amtArg)) {
    console.error('Invalid amount (not a number). Use --raw to supply raw base-units.');
    process.exit(2);
  }
}

async function sleep(ms){ return new Promise(r=>setTimeout(r, ms)); }

async function fetchWithTimeout(url, opts={}, timeout=30_000){
  const controller = new AbortController();
  const timer = setTimeout(()=>controller.abort(), timeout);
  try {
    const res = await fetch(url, { signal: controller.signal, ...opts });
    clearTimeout(timer);
    return res;
  } catch(e) {
    clearTimeout(timer);
    throw e;
  }
}

async function readTokenListCache(){
  try {
    const st = await fs.stat(TOKEN_CACHE_PATH);
    const age = Date.now() - st.mtimeMs;
    if (age > TOKEN_CACHE_TTL) return null;
    const raw = await fs.readFile(TOKEN_CACHE_PATH,'utf8');
    return JSON.parse(raw);
  } catch(e){ return null; }
}
async function writeTokenListCache(obj){
  try { await fs.writeFile(TOKEN_CACHE_PATH, JSON.stringify({fetched:Date.now(), data: obj}), 'utf8'); } catch(e){}
}

async function fetchTokenList(){
  // try cache first
  const cached = await readTokenListCache();
  if (cached?.data) return cached.data;

  for (const u of TOKEN_LIST_URLS){
    try {
      const res = await fetchWithTimeout(u, { method:'GET' }, 10_000);
      if (!res.ok) {
        if (debug) console.warn(`[jupQuote] token-list fetch -> HTTP ${res.status} for ${u}`);
        continue;
      }
      const t = await res.text();
      const json = JSON.parse(t);
      await writeTokenListCache(json);
      return json;
    } catch(e){
      if (debug) console.warn(`[jupQuote] token-list fetch -> error for ${u}: ${e.message||e}`);
      continue;
    }
  }
  throw new Error('token-list-unavailable');
}

function findTokenInfo(tokenList, mint){
  if (!Array.isArray(tokenList)) return null;
  return tokenList.find(t => t.address === mint) || null;
}

async function tryEndpoints(bodyObj, opts = {}) {
  // endpoints (path + preferred method). We'll try each entry, and on 405
  // automatically retry the same endpoint with GET (query-string) where sensible.
  const ENDPOINTS = [
    { path: '/v6/quote', method: 'POST' },
    { path: '/v6/quote', method: 'GET', asQuery: true },
    { path: '/v1/quote', method: 'POST' },
    { path: '/v1/quote', method: 'GET', asQuery: true },
    { path: '/swap/v1/quote', method: 'GET', asQuery: true },
    { path: '/quote', method: 'GET', asQuery: true },
  ];
  const headersBase = { 'Content-Type': 'application/json' };
  if (process.env.JUPITER_API_KEY) headersBase['x-api-key'] = process.env.JUPITER_API_KEY;

  const maxRetries = opts.maxRetries ?? 2;
  for (const ep of ENDPOINTS) {
    let attempt = 0;
    while (attempt <= maxRetries) {
      attempt++;
      try {
        let url = JUP_BASE + ep.path;
        const headers = { ...headersBase };
        let fetchOpts = { method: ep.method, headers };

        if (ep.asQuery) {
          const params = new URLSearchParams({
            platform: 'solana',
            inputMint: bodyObj.inputMint,
            outputMint: bodyObj.outputMint,
            amount: String(bodyObj.amount),
          });
          url = url + '?' + params.toString();
        } else if (ep.method !== 'GET') {
          fetchOpts.body = JSON.stringify(bodyObj);
        }

        const res = await fetchWithTimeout(url, fetchOpts, 20_000);
        const text = await res.text();

        if (opts.debug) {
          try {
            const safeName = ep.path.replace(/\W/g,'_') + '_' + ep.method + '_' + Date.now();
            await fs.writeFile(path.join(os.tmpdir(), `jup_debug_${safeName}.txt`), `${url}\n\nSTATUS:${res.status}\n\n${text}`, 'utf8').catch(()=>{});
          } catch(e){ /* ignore */ }
        }

        if (res.ok) {
          try { return { ok:true, ep:url, json: JSON.parse(text) }; } catch(e) { return { ok:true, ep:url, text }; }
        }

        if (res.status === 405) {
          console.warn(`[jupQuote] endpoint ${ep.path} -> 405 Method Not Allowed. Will try GET fallback if available.`);
          break; // go to next endpoint (there will be a GET variant entry)
        }

        if (res.status === 429) {
          const ra = res.headers.get('retry-after');
          const retryAfter = Number(ra || '3') * 1000;
          const sleepMs = Math.max(retryAfter, 250 * Math.pow(2, attempt-1));
          console.log(`[jupQuote] 429 -> sleeping ${sleepMs}ms (Retry-After=${ra||'NA'})`);
          await sleep(sleepMs);
          if (attempt > maxRetries) return { ok:false, ep:url, status:429, text };
          continue;
        }

        // other non-ok: return diagnostic (body often contains JSON)
        return { ok:false, ep:url, status: res.status, text };
      } catch (err) {
        console.error(`[jupQuote] fetch error for ${ep.path} (attempt ${attempt}):`, err.message || err);
        if (attempt > maxRetries) return { ok:false, ep: JUP_BASE + ep.path, error: err.message || String(err) };
        await sleep(250 * attempt);
      }
    }
  }
  return { ok:false, error:'no-endpoint-tried' };
}

async function singleQuote(inputMint, outputMint, amountBase, opts={}) {
  const body = { inputMint, outputMint, amount: String(amountBase), platform: 'solana' };
  const res = await tryEndpoints(body, { maxRetries: 2, debug: opts.debug });
  return res;
}

async function getQuote(fromSym, toSym, amountUi, opts = {}) {
  const inputMint = toMint(fromSym);
  const outputMint = toMint(toSym);
  const inDec = toDecimals(fromSym);
  const outDec = toDecimals(toSym);

  // amount in base units if --raw, otherwise convert
  const amountBase = rawFlag ? BigInt(String(amountUi)) : BigInt(Math.floor(Number(amountUi) * 10 ** inDec));

  // attempt: token-list (optional)
  let tokenList = null;
  try {
    tokenList = await fetchTokenList();
  } catch(e){
    if (debug) console.warn('[jupQuote] WARNING: failed to fetch token-list (proceeding without it).');
  }

  const tokenInInfo = tokenList ? findTokenInfo(tokenList, inputMint) : null;
  const tokenOutInfo = tokenList ? findTokenInfo(tokenList, outputMint) : null;

  console.log('[jupQuote] token-list:', `input=${ tokenInInfo ? `${tokenInInfo.symbol}(${tokenInInfo.decimals})` : 'NOT FOUND' }`,
                               ` output=${ tokenOutInfo ? `${tokenOutInfo.symbol}(${tokenOutInfo.decimals})` : (toSymbolFromMint(outputMint)||'NOT FOUND') }`);

  // Try direct route first
  console.log('[jupQuote] Trying direct quote (with endpoint fallback)...');
  const direct = await singleQuote(inputMint, outputMint, amountBase, { debug });
  if (direct.ok) {
    const q = direct.json;
    console.log('✓ Direct Quote OK');
    console.log('  URL:', direct.ep);
    console.log('  pair:', (tokenInInfo?.symbol || fromSym).toUpperCase(), '→', (tokenOutInfo?.symbol || toSymName(outputMint,toSym)).toUpperCase());
    const inAmount = q.inAmount ?? q.in_amount ?? bodyOr(q,'inAmount');
    const outAmount = q.outAmount ?? q.out_amount ?? bodyOr(q,'outAmount');
    console.log('  in :', fmt(inAmount || amountBase, inDec), `(${inAmount || amountBase})`);
    console.log('  out:', fmt(outAmount || 0, outDec), `(${outAmount || 0})`);
    if (q.priceImpactPct!=null) console.log('  impact:', (Number(q.priceImpactPct)*100).toFixed(2)+'%');
    return;
  } else {
    if (direct.status || direct.text) {
      if (direct.status === 405 || (direct.text && direct.text.includes('Method Not Allowed'))) {
        console.warn('[jupQuote] endpoint returned 405; script will try GET fallback.');
      }
      const diag = direct.text || direct.error || JSON.stringify(direct);
      console.log('[jupQuote] Direct route failed.', typeof diag === 'string' ? `endpoint ${direct.ep} -> ${direct.status||''} ${diag}` : diag);
    } else {
      console.log('[jupQuote] Direct route failed.', direct.error || JSON.stringify(direct));
    }
  }

  // If not found, try 2-hop via common intermediates (USDC, USDC22, USDT)
  const intermediates = [USDC, USDC22, USDT];
  console.log('[jupQuote] Trying 2-hop via common intermediates...');
  for (const mid of intermediates) {
    // leg1: input -> mid
    process.stdout.write(`  Trying leg1: ${short(inputMint)} -> ${short(mid)}\n`);
    const leg1 = await singleQuote(inputMint, mid, amountBase, { debug });
    if (!leg1.ok) {
      process.stdout.write(`    leg1 failed: ${leg1.status||''} ${leg1.text ? leg1.text.toString().slice(0,200) : leg1.error || ''}\n`);
      continue;
    }
    // compute intermediate out (use returned outAmount if present)
    const q1 = leg1.json;
    const leg1OutRaw = q1.outAmount ?? q1.out_amount ?? bodyOr(q1,'outAmount');
    if (!leg1OutRaw) {
      process.stdout.write(`    leg1 had no out amount, skipping\n`);
      continue;
    }
    process.stdout.write(`    leg1 out: ${fmt(leg1OutRaw, toDecimals(mid))} (${leg1OutRaw})\n`);
    // leg2: mid -> outputMint (use leg1OutRaw as amount)
    process.stdout.write(`  Trying leg2: ${short(mid)} -> ${short(outputMint)}\n`);
    const leg2 = await singleQuote(mid, outputMint, leg1OutRaw, { debug });
    if (!leg2.ok) {
      process.stdout.write(`    leg2 failed: ${leg2.status||''} ${leg2.text ? leg2.text.toString().slice(0,200) : leg2.error || ''}\n`);
      continue;
    }
    const q2 = leg2.json;
    const finalOut = q2.outAmount ?? q2.out_amount ?? bodyOr(q2,'outAmount');
    console.log('✓ 2-hop Quote OK');
    console.log('  route:', short(inputMint), '→', short(mid), '→', short(outputMint));
    console.log('  in :', fmt(amountBase, inDec), `(${amountBase})`);
    console.log('  mid out:', fmt(leg1OutRaw, toDecimals(mid)), `(${leg1OutRaw})`);
    console.log('  out:', fmt(finalOut || 0, outDec), `(${finalOut || 0})`);
    if ((q1.priceImpactPct!=null) || (q2.priceImpactPct!=null)) {
      console.log('  impact legs:', (q1.priceImpactPct!=null? (Number(q1.priceImpactPct)*100).toFixed(2)+'%':'?'),
                                (q2.priceImpactPct!=null? (Number(q2.priceImpactPct)*100).toFixed(2)+'%':'?'));
    }
    return;
  }

  console.log('[jupQuote] No route found (direct or 2-hop).');
}

function short(x){
  if (!x) return '';
  if (x.length > 16) return x.slice(0,6) + '...' + x.slice(-6);
  return x;
}
function toSymName(mint, fallback){
  const s = toSymbolFromMint(mint);
  if (s) return s;
  return fallback;
}
function bodyOr(obj, key) {
  // some responses use different shapes; try common names
  if (!obj) return null;
  if (obj[key]!=null) return obj[key];
  if (obj.quote && obj.quote[key]!=null) return obj.quote[key];
  if (obj.data && obj.data[0] && obj.data[0][key]!=null) return obj.data[0][key];
  return null;
}

// main
(async ()=>{
  try {
    let amountArg;
    if (rawFlag) {
      // raw supply provided
      amountArg = args[2];
      if (!amountArg) { console.error('When using --raw supply a raw base-unit integer amount (no decimal).'); process.exit(2); }
    } else {
      amountArg = Number(args[2] || '0.02');
    }
    await getQuote(fromArg, toArg, amountArg, { debug });
  } catch (e){
    if (debug) console.error(e);
    console.error('[jupQuote] Quote error:', e.message || e);
    process.exit(1);
  }
})();
