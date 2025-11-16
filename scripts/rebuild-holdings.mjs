import dotenv from 'dotenv'; dotenv.config();
import fs from 'fs';
import { PublicKey } from '@solana/web3.js';

const { getPrimaryConnection } = await import('../bot/utils/rpcRouter.mjs');

const WALLET = new PublicKey(process.env.WALLET_ADDRESS);
const TOKEN_KEG = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');

// TOKEN_2022 from env, or default if TOKEN_2022_ENABLED=true
const TOKEN_2022_DEFAULT = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const token2022Str = process.env.TOKEN_2022 ||
  (String(process.env.TOKEN_2022_ENABLED ?? 'false') === 'true' ? TOKEN_2022_DEFAULT : '');
const TOKEN_2022 = token2022Str ? new PublicKey(token2022Str) : null;

const HOLDINGS_PATH = './data/holdings.json';
const conn = getPrimaryConnection('confirmed');

function readHoldings() {
  try { return JSON.parse(fs.readFileSync(HOLDINGS_PATH, 'utf8') || '{}'); } catch { return {}; }
}
function writeHoldings(obj) {
  fs.mkdirSync('./data', { recursive: true });
  fs.writeFileSync(HOLDINGS_PATH, JSON.stringify(obj, null, 2));
}
const cleanMint = s => String(s||'').match(/[1-9A-HJ-NP-Za-km-z]{32,44}/)?.[0] || null;

function toMap(rows) {
  const map = new Map();
  for (const r of rows) {
    const info = r?.account?.data?.parsed?.info; if (!info) continue;
    const mint = cleanMint(info.mint); if (!mint) continue;
    const ta = info?.tokenAmount; if (!ta) continue;
    const dec = Number(ta.decimals||0);
    const amt = BigInt(ta.amount||'0');
    const prev = map.get(mint) || { amount: 0n, decimals: dec };
    map.set(mint, { amount: prev.amount + amt, decimals: dec });
  }
  return map;
}

async function scanByProgram(programId) {
  const res = await conn.getParsedTokenAccountsByOwner(WALLET, { programId }, 'confirmed');
  return res.value || [];
}

function mergeHoldings(balMap, old) {
  const out = { ...old };
  for (const [mint, { amount, decimals }] of balMap.entries()) {
    const ui = Number(amount) / Math.pow(10, decimals || 0);
    if (ui <= 0) continue;
    out[mint] = {
      ...(old[mint]||{}),
      decimals,
      amountRaw: amount.toString(),
      uiAmount: ui,
      // keep existing metadata if present (buyPrice, symbol, feeBuySol, etc.)
    };
  }
  // prune zero balances that may be left over
  for (const k of Object.keys(out)) {
    if (!out[k]?.uiAmount || out[k].uiAmount <= 0) delete out[k];
  }
  return out;
}

(async () => {
  const old = readHoldings();
  const keg = await scanByProgram(TOKEN_KEG);
  const mapKeg = toMap(keg);
  let combined = new Map(mapKeg);

  if (TOKEN_2022) {
    const t22 = await scanByProgram(TOKEN_2022);
    const map22 = toMap(t22);
    for (const [m,v] of map22.entries()) {
      const prev = combined.get(m) || { amount: 0n, decimals: v.decimals };
      combined.set(m, { amount: prev.amount + v.amount, decimals: v.decimals });
    }
  }

  const merged = mergeHoldings(combined, old);
  writeHoldings(merged);
  console.log('✅ rebuilt holdings:', Object.keys(merged).length, 'mints');
})();
