// File: scripts/diagRouting.mjs
import dotenv from 'dotenv';
dotenv.config({ override: true });
import fetch from 'node-fetch';
import { Connection, PublicKey } from '@solana/web3.js';
import * as ray from '@raydium-io/raydium-sdk';

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const amtLamports = 20_000_000; // 0.02 SOL

console.log('──────────────────────────────────────────────');
console.log('🔧 RPC Diagnostic Snapshot');
console.log('──────────────────────────────────────────────');
console.log('RPC_URL            =', process.env.RPC_URL);
console.log('SCAN_RPC_URL       =', process.env.SCAN_RPC_URL || '(unset)');
console.log('RPC_URLS           =', process.env.RPC_URLS || '(unset)');
console.log('RPC_WS_URLS        =', process.env.RPC_WS_URLS || '(unset)');
console.log('HELIUS_API_KEYS    =', process.env.HELIUS_API_KEYS || '(unset)');
console.log('QUICKNODE_RPC_URL  =', process.env.QUICKNODE_RPC_URL || '(unset)');
console.log('──────────────────────────────────────────────');

async function checkJup() {
  const baseUrl = process.env.JUP_PRO_BASE_URL || 'https://api.jup.ag';
  const url = `${baseUrl}/swap/v1/quote?inputMint=${WSOL}&outputMint=${USDC}&amount=${amtLamports}&swapMode=ExactIn&slippageBps=2000&onlyDirectRoutes=true&restrictIntermediateTokens=true&maxAccounts=48`;
  try {
    const headers = { accept: 'application/json' };
    if (process.env.JUP_API_KEY) headers['x-api-key'] = process.env.JUP_API_KEY;
    const res = await fetch(url, { headers });
    const text = await res.text();
    const data = JSON.parse(text.replace(/^[)\]}',\s]+/, ''));
    if (!res.ok) return console.log('[JUP] HTTP', res.status, text.slice(0, 160));
    const best = data?.data?.[0];
    if (best)
      console.log('[JUP] ✅ Route exists via:', best.marketInfos?.map(x => x.label).join(' → '));
    else console.log('[JUP] ✖ No route returned (data[] empty).');
  } catch (e) {
    console.log('[JUP] error:', e.message || e);
  }
}

function pk(v) {
  try { return new PublicKey(v); } catch { return null; }
}

/*
  Robust Raydium probe (patched for Helius + QuickNode):
  - Use HTTP RPC for account scans (never WSS).
  - Try multiple HTTP endpoints until we get program accounts.
  - Guard the SDK call (catch internal crashes).
  - Fall back to byte-scan if SDK fails or node returns 0 accounts.
*/
async function checkRaydium() {
  // Candidate HTTP endpoints (priority: Helius → QuickNode → public)
  const candidates = [
    process.env.RPC_HTTP_URL,
    process.env.RPC_URL,
    process.env.HELIUS_PRIMARY,
    process.env.HELIUS_RPC_URL,
    process.env.QUICKNODE_RPC_URL,
    'https://mainnet.helius-rpc.com', // generic helius fallback
    'https://api.mainnet-beta.solana.com',
    'https://rpc.ankr.com/solana'
  ].filter(Boolean).map(s => String(s));

  // Normalize: ensure HTTPS
  const httpCandidates = candidates.map(c => {
    if (c.startsWith('wss://')) return c.replace(/^wss:\/\//, 'https://');
    return c;
  });

  // choose first that starts with http, else fallback to public mainnet endpoint
  let httpUrl = httpCandidates.find(u => u && u.startsWith('http')) || 'https://api.mainnet-beta.solana.com';
  // If env forced SCAN_RPC_URL and it's http, prefer that
  if (process.env.SCAN_RPC_URL && process.env.SCAN_RPC_URL.startsWith('http')) httpUrl = process.env.SCAN_RPC_URL;

  console.log('[RAY] candidate HTTP endpoints (in order):');
  httpCandidates.forEach((u, i) => console.log(`   ${i + 1}. ${u}`));

  // helper to try multiple nodes for getProgramAccounts
  async function findConnectionThatReturnsAccounts(programId, limitTry = 1) {
    for (const candidate of httpCandidates) {
      const url = candidate && candidate.startsWith('http') ? candidate : httpUrl;
      try {
        const conn = new Connection(url, 'confirmed');
        let accounts = [];
        try {
          accounts = await conn.getProgramAccounts(programId, { commitment: 'confirmed' });
        } catch (e) {
          try {
            accounts = await conn.getProgramAccounts(programId, { commitment: 'confirmed', encoding: 'base64' });
          } catch (e2) {
            console.log(`[RAY] provider ${url} rejected getProgramAccounts: ${e2.message || e2}`);
            continue;
          }
        }
        console.log(`[RAY] ✅ getProgramAccounts succeeded on ${url} (${accounts.length} accounts)`);
        return { ok: true, connection: conn, url, accounts };
      } catch (e) {
        console.log(`[RAY] connection test failed for ${candidate}: ${e && e.message ? e.message : e}`);
        continue;
      }
    }
    return { ok: false, error: 'no-connection-found' };
  }

  // load program IDs
  const rawPrograms = String(
    process.env.RAYDIUM_AMM_PROGRAM_IDS ||
      '675kPX9MHTjS2zt1qfr1NVHuzeLXFQM9H24wFSUt1Mp8,RVKd61ztZW9Biv6j4zZz4dKKdTqvJdtpXwo1j3gt9M8'
  )
    .split(/[,\s;]+/)
    .map(x => x.trim())
    .filter(Boolean);

  const programs = rawPrograms.map(pk).filter(Boolean);
  const inPk = pk(WSOL);
  const outPk = pk(USDC);
  if (!inPk || !outPk) {
    console.log('[RAY] ⚠️ Invalid mint(s) configured for probe.');
    return;
  }

  console.log('[RAY] programs to try:', rawPrograms.join(', ') || '(none)');

  // Try SDK per-program probe but be VERY defensive against SDK internal crashes
  async function trySdkPerProgram(programId, connection) {
    const shapes = [
      { call: () => ray.Liquidity.getAssociatedPoolKeys({ connection, programId, baseMint: inPk, quoteMint: outPk }), desc: 'baseMint/quoteMint (PublicKey objects)' },
      { call: () => ray.Liquidity.getAssociatedPoolKeys({ connection, programId, mintA: inPk, mintB: outPk }), desc: 'mintA/mintB (PublicKey objects)' },
      { call: () => ray.Liquidity.getAssociatedPoolKeys({ connection, programId, baseMintAddress: inPk.toBase58(), quoteMintAddress: outPk.toBase58() }), desc: 'baseMintAddress/quoteMintAddress (strings)' },
      { call: () => ray.Liquidity.getAssociatedPoolKeys({ connection, programId, mintA: inPk.toBase58(), mintB: outPk.toBase58() }), desc: 'mintA/mintB (strings)' },
      { call: () => ray.Liquidity.getAssociatedPoolKeys(connection, programId, inPk, outPk), desc: 'positional (connection, programId, inPk, outPk)' }
    ];
    if (!ray?.Liquidity || typeof ray.Liquidity.getAssociatedPoolKeys !== 'function') {
      return { ok: false, error: 'SDK missing getAssociatedPoolKeys' };
    }
    for (const s of shapes) {
      try {
        const res = await s.call();
        if (res && (res.id || res.poolId || res.ammId)) {
          return { ok: true, result: res, shape: s.desc };
        }
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        console.log(`[RAY] probe attempt failed for program ${programId.toBase58()} (shape: ${s.desc}) → ${msg}`);
      }
    }
    return { ok: false, error: 'no-shape-worked' };
  }

  // 1) Try SDK-based probe using an HTTP connection that supports getProgramAccounts
  for (const pid of programs) {
    const foundConn = await findConnectionThatReturnsAccounts(pid);
    if (!foundConn.ok) {
      console.log(`[RAY] No RPC node available that permits getProgramAccounts for program ${pid.toBase58()}; skipping SDK per-program probe.`);
      continue;
    }
    const conn = foundConn.connection;
    try {
      if (ray?.Liquidity && typeof ray.Liquidity.getAssociatedPoolKeys === 'function') {
        console.log('[RAY] using legacy Liquidity interface (SDK probe)');
        const out = await trySdkPerProgram(pid, conn);
        if (out.ok) {
          const r = out.result;
          const idStr = (r.id || r.poolId || r.ammId)?.toBase58?.() || (r.id || r.poolId || r.ammId) || '(unknown-id)';
          console.log(`[RAY] ✅ Direct pool found (program=${pid.toBase58()}, shape=${out.shape}):`, idStr);
          return;
        } else {
          console.log(`[RAY] SDK probe did not find pool (program=${pid.toBase58()}, reason=${out.error})`);
        }
      } else {
        console.log('[RAY] ⚠️ SDK missing Liquidity.getAssociatedPoolKeys, skipping SDK probe');
      }
    } catch (err) {
      console.log(`[RAY] unexpected SDK probe exception for ${pid.toBase58()}:`, err && err.message ? err.message : err);
    }
  }

  // 2) RPC fallback: byte-scan program accounts but attempt across multiple HTTP providers
  async function scanProgramForMintAcrossNodes(programId, limit = 500) {
    for (const candidate of httpCandidates.concat(httpUrl)) {
      const url = candidate && candidate.startsWith('http') ? candidate : httpUrl;
      const conn = new Connection(url, 'confirmed');
      console.log(`[RAY] RPC fallback: scanning up to ${limit} accounts for program ${programId.toBase58()} on ${url} (this may take a moment)`);
      try {
        const accounts = await conn.getProgramAccounts(programId, { commitment: 'confirmed' }).catch(e => {
          return conn.getProgramAccounts(programId, { commitment: 'confirmed', encoding: 'base64' }).catch(e2 => {
            console.log(`[RAY] provider ${url} rejected getProgramAccounts for ${programId.toBase58()}: ${e2.message || e2}`);
            return [];
          });
        });
        if (!Array.isArray(accounts) || accounts.length === 0) {
          console.log(`[RAY] RPC scan for ${programId.toBase58()} on ${url} scanned ${Array.isArray(accounts) ? accounts.length : 0} accounts (no match)`);
          continue;
        }
        const sliceCount = Math.min(accounts.length, limit);
        const baseBuf = inPk.toBuffer();
        const quoteBuf = outPk.toBuffer();
        for (let i = 0; i < sliceCount; i++) {
          const acc = accounts[i];
          const data = acc.account && acc.account.data ? acc.account.data : acc.data;
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(Array.isArray(data) ? data : (typeof data === 'string' ? data : ''), 'base64');
          if (!buf || buf.length === 0) continue;
          if (buf.includes(baseBuf) && buf.includes(quoteBuf)) {
            console.log('[RAY] ✅ Candidate pool account found at', acc.pubkey.toBase58(), 'owned by', programId.toBase58(), 'via', url);
            return { ok: true, pubkey: acc.pubkey.toBase58(), url };
          }
        }
        console.log(`[RAY] RPC scan for ${programId.toBase58()} on ${url} scanned ${sliceCount} accounts (no match)`);
      } catch (e) {
        console.log(`[RAY] RPC scan error for ${programId.toBase58()} on ${url}:`, e && e.message ? e.message : e);
        continue;
      }
    }
    return { ok: false };
  }

  for (const pid of programs) {
    const res = await scanProgramForMintAcrossNodes(pid, 500);
    if (res.ok) {
      console.log('[RAY] ⚠️ Found candidate via RPC-scan:', res.pubkey, 'node:', res.url);
      return;
    }
  }

  // Direct test for known WSOL/USDC pool (Raydium mainnet)
  try {
    const knownPool = new PublicKey('7tC3DkKufLh4aMprka1FYsbAhfGooxQ7GUBtHbYym26D');
    const conn = new Connection(process.env.SCAN_RPC_URL, 'confirmed');
    const accInfo = await conn.getAccountInfo(knownPool);
    if (accInfo) {
      console.log('[RAY] ✅ Direct fetch succeeded for known WSOL/USDC pool:', knownPool.toBase58());
      console.log('[RAY] account data length =', accInfo.data.length, 'lamports =', accInfo.lamports);
    } else {
      console.log('[RAY] ⚠️ Direct fetch for known pool returned null.');
    }
  } catch (e) {
    console.log('[RAY] ⚠️ Direct fetch exception:', e.message || e);
  }

  console.log('[RAY] ✖ WSOL/USDC pool not found (robust probe completed).');
}

await checkJup();
await checkRaydium();
