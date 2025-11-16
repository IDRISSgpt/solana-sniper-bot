import { sendWithJitoFallback } from '../bot/utils/sendTx.mjs';
import { addComputeBudgetIxns } from '../bot/utils/feeTuner.mjs';
// sell.js - manual token -> SOL swap using Jupiter, signed by local keypair
import 'dotenv/config';
import fs from 'fs';
import {
  VersionedTransaction,
  PublicKey,
  Keypair,
  Connection,
} from '@solana/web3.js';

// If you're on Node < 18, uncomment the next line and add node-fetch:
// import fetch from 'node-fetch';

// ---- config ----
const RPC_URL = process.env.RPC_URL || 'https://api.mainnet-beta.solana.com';
const KEYPAIR_PATH =
  process.env.KEYPAIR_PATH || `${process.env.HOME}/.config/solana/id.json`;

const SELL_SLIPPAGE_BPS = Number(process.env.SELL_SLIPPAGE_BPS ?? 2000);
const JUP_CU_PRICE_ULO = Number(process.env.JUP_CU_PRICE_ULO ?? 20000);
const JUP_SHARED_ACCOUNTS = String(process.env.JUP_SHARED_ACCOUNTS ?? 'false') === 'true';
const MAX_SELL_IMPACT_PCT = Number(process.env.MAX_SELL_IMPACT_PCT ?? 40);

// Fallback order when generic route is bad or missing
const SELL_VENUE_ORDER = String(
  process.env.SELL_VENUE_ORDER ?? 'Jupiter,Meteora,Raydium'
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const TOKEN_2022_DEFAULT =
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const TOKEN_KEG = new PublicKey(
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
);
const TOKEN_2022 = (() => {
  try {
    const raw = String(process.env.TOKEN_2022 || '')
      .normalize('NFKC')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .trim();
    return new PublicKey(raw || TOKEN_2022_DEFAULT);
  } catch {
    return new PublicKey(TOKEN_2022_DEFAULT);
  }
})();const JUP = (process.env.JUP_BASE_URL || 'https://lite-api.jup.ag').replace(/\/\/+$/,'');
const JUP_BASE_URL = JUP;
const JUPITER_API_URL = JUP;
const WSOL = 'So11111111111111111111111111111111111111112';

// ---- helpers ----
function clean(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim();
}
function extractMint(text) {
  const cleaned = clean(text);
  const m = cleaned.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/);
  return m ? m[0] : null;
}
function safePk(input) {
  const m = extractMint(input);
  if (!m) return null;
  try {
    return new PublicKey(m);
  } catch {
    return null;
  }
}
function loadKeypair(p) {
  const txt = fs.readFileSync(p, 'utf8');
  let arr;
  try {
    arr = JSON.parse(txt);
  } catch {
    throw new Error(`Keypair file must be JSON array`);
  }
  if (!Array.isArray(arr)) throw new Error(`Keypair file must be JSON array`);
  return Keypair.fromSecretKey(Uint8Array.from(arr));
}

async function getTokenBalanceBaseUnits(conn, owner, mintPk) {
  let total = 0n,
    decimals = 0,
    hitsKeg = 0,
    hits22 = 0;

  // by mint (fast path)
  try {
    const r = await conn.getParsedTokenAccountsByOwner(
      owner,
      { mint: mintPk },
      'confirmed'
    );
    for (const a of r.value) {
      const ta = a?.account?.data?.parsed?.info?.tokenAmount;
      if (!ta) continue;
      total += BigInt(ta.amount);
      decimals = ta.decimals ?? decimals;
      hitsKeg++;
    }
  } catch {}

  // tokenkeg program scan
  if (total === 0n) {
    try {
      const r = await conn.getParsedTokenAccountsByOwner(
        owner,
        { programId: TOKEN_KEG },
        'confirmed'
      );
      for (const a of r.value) {
        const info = a?.account?.data?.parsed?.info;
        if (info?.mint !== mintPk.toBase58()) continue;
        const ta = info?.tokenAmount;
        if (!ta) continue;
        total += BigInt(ta.amount);
        decimals = ta.decimals ?? decimals;
        hitsKeg++;
      }
    } catch {}
  }

  // token-2022 program scan
  try {
    const r = await conn.getParsedTokenAccountsByOwner(
      owner,
      { programId: TOKEN_2022 },
      'confirmed'
    );
    for (const a of r.value) {
      const info = a?.account?.data?.parsed?.info;
      if (info?.mint !== mintPk.toBase58()) continue;
      const ta = info?.tokenAmount;
      if (!ta) continue;
      total += BigInt(ta.amount);
      decimals = ta.decimals ?? decimals;
      hits22++;
    }
  } catch {}

  console.log(
    `Balance probe hits: tokenkeg=${hitsKeg} token2022=${hits22}`
  );
  return { amount: total, decimals };
}

function applyDexFlags(qs, onlyDexes) {
  if (!onlyDexes) return;
  const d = String(onlyDexes).toLowerCase().includes('meteora')
    ? 'Meteora,Meteora DLMM'
    : String(onlyDexes);
  qs.append('onlyDexes', d);
  qs.append('onlyDirectRoutes', 'true');
  qs.append('restrictIntermediateTokens', 'true');
  qs.append('maxAccounts', '64');
}

async function jupQuote({ inMint, outMint, amount, onlyDexes }) {
  const qs = new URLSearchParams({
    inputMint: inMint,
    outputMint: outMint,
    amount: String(amount),
    slippageBps: String(SELL_SLIPPAGE_BPS),
    asLegacyTransaction: 'false',
  });
  applyDexFlags(qs, onlyDexes);

  const res = await (globalThis.fetch)(
    `${JUP}/swap/v1/quote?${qs.toString()}`
  );
  if (!res.ok) throw new Error(`QUOTE_${res.status}`);
  const json = await res.json();

  // Normalize "first route"
  if (Array.isArray(json.data) && json.data[0]) return json.data[0];
  if (
    json.inputMint &&
    (json.outAmount || (Array.isArray(json.routePlan) && json.routePlan.length))
  )
    return json;

  throw new Error('NO_ROUTE');
}

async function jupSwap(route, ownerPk, { restrictDex } = {}) {
  const body = {
    quoteResponse: route,
    userPublicKey: ownerPk.toBase58(),
    wrapAndUnwrapSol: true,
    dynamicComputeUnitLimit: true,
    slippageBps: SELL_SLIPPAGE_BPS,
    asLegacyTransaction: false,
    useSharedAccounts: JUP_SHARED_ACCOUNTS,
    ...(JUP_CU_PRICE_ULO > 0
      ? { computeUnitPriceMicroLamports: JUP_CU_PRICE_ULO }
      : {}),
  };
  if (restrictDex) {
    body.restrictDexes = Array.isArray(restrictDex)
      ? restrictDex
      : [restrictDex];
  }

  const res = await (globalThis.fetch)(`${JUP}/swap/v1/swap`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`SWAP_${res.status}`);
  const json = await res.json();
  if (!json?.swapTransaction) throw new Error('SWAP_NO_TX');
  return json.swapTransaction;
}

// ---- main ----
(async () => {
  const [mintArg, pctOrUnitsArgRaw] = process.argv.slice(2);
  if (!mintArg) {
    console.log(
      'Usage:\n' +
        '  node sell.js <MINT|solscan-url> [PCT|TOKEN_UNITS]\n' +
        'Examples:\n' +
        '  node sell.js D...          1       (100%)\n' +
        '  node sell.js D...          25%     (25%)\n' +
        '  node sell.js D...          0.25    (25%)\n' +
        '  node sell.js D...          12345   (sell 12,345 token units)'
    );
    process.exit(1);
  }

  const mintPk = safePk(mintArg);
  if (!mintPk) throw new Error('Invalid mint');

  // Parse pct/units
  let pctOrUnitsArg = pctOrUnitsArgRaw;
  let pctFromPercent = null;
  if (typeof pctOrUnitsArg === 'string' && pctOrUnitsArg.trim().endsWith('%')) {
    const n = parseFloat(pctOrUnitsArg.replace('%', '').trim());
    pctFromPercent = Number.isFinite(n) ? n / 100 : null;
  }

  const keypair = loadKeypair(KEYPAIR_PATH);
  const conn = new Connection(RPC_URL, 'confirmed');

  console.log(`Owner: ${keypair.publicKey.toBase58()}`);
  console.log(`Mint : ${mintPk.toBase58()}`);

  // 1) read on-chain token balance
  const { amount, decimals } = await getTokenBalanceBaseUnits(
    conn,
    keypair.publicKey,
    mintPk
  );
  if (amount <= 0n) throw new Error('ZERO_BALANCE');

  // 2) decide sell amount
  let sellBaseUnits;
  if (!pctOrUnitsArg || Number(pctOrUnitsArg) === 1) {
    sellBaseUnits = amount; // 100%
  } else {
    // percent "25%" has precedence
    if (pctFromPercent != null && pctFromPercent > 0 && pctFromPercent <= 1) {
      sellBaseUnits = BigInt(Math.floor(Number(amount) * pctFromPercent));
    } else {
      const n = Number(pctOrUnitsArg);
      if (Number.isFinite(n) && n > 0 && n <= 1) {
        sellBaseUnits = BigInt(Math.floor(Number(amount) * n)); // percentage
      } else if (Number.isFinite(n) && n > 1) {
        const scale = 10 ** (decimals || 0);
        const units = BigInt(Math.floor(n * scale));
        sellBaseUnits = units > amount ? amount : units;
      } else {
        throw new Error(
          'Bad second arg: expect percent in (0,1] (e.g. 0.25 or 25%) or exact token units'
        );
      }
    }
  }

  console.log(
    `Balance: ${(Number(amount) / 10 ** decimals).toFixed(8)} tokens (decimals=${decimals})`
  );
  console.log(
    `Selling: ${(Number(sellBaseUnits) / 10 ** decimals).toFixed(8)} tokens`
  );

  // 3) get Jupiter quote (token -> WSOL), with venue fallbacks
  async function quoteWithFallback() {
    // Try general first
    try {
      const r = await jupQuote({
        inMint: mintPk.toBase58(),
        outMint: WSOL,
        amount: sellBaseUnits.toString(),
      });
      const impactPct = Number(r?.priceImpactPct ?? 0) * 100;
      if (Number.isFinite(impactPct) && impactPct > MAX_SELL_IMPACT_PCT) {
        console.log(
          `Quote impact ${impactPct.toFixed(
            2
          )}% exceeds cap ${MAX_SELL_IMPACT_PCT}%. Trying venue fallbacks…`
        );
        throw new Error('IMPACT_TOO_HIGH');
      }
      return { route: r, venue: 'Jupiter', restricted: null };
    } catch {
      // Fall back by SELL_VENUE_ORDER
      for (const v of SELL_VENUE_ORDER) {
        const vx = v.toLowerCase();
        try {
          if (vx.startsWith('meteora')) {
            const r = await jupQuote({
              inMint: mintPk.toBase58(),
              outMint: WSOL,
              amount: sellBaseUnits.toString(),
              onlyDexes: 'Meteora,Meteora DLMM',
            });
            return {
              route: r,
              venue: 'Meteora',
              restricted: ['Meteora', 'Meteora DLMM'],
            };
          }
          if (vx.startsWith('raydium')) {
            const r = await jupQuote({
              inMint: mintPk.toBase58(),
              outMint: WSOL,
              amount: sellBaseUnits.toString(),
              onlyDexes: 'Raydium',
            });
            return { route: r, venue: 'Raydium', restricted: ['Raydium'] };
          }
          // plain Jupiter retry
          if (vx === 'jupiter') {
            const r = await jupQuote({
              inMint: mintPk.toBase58(),
              outMint: WSOL,
              amount: sellBaseUnits.toString(),
            });
            return { route: r, venue: 'Jupiter', restricted: null };
          }
        } catch (e) {
          console.log(`[route-fallback] ${v} failed: ${e?.message || e}`);
        }
      }
      throw new Error('NO_ROUTE');
    }
  }

  const { route, venue, restricted } = await quoteWithFallback();

  const priceImpactPct = Number(route?.priceImpactPct ?? 0) * 100;
  const estOutSol = (Number(route?.outAmount ?? 0) / 1e9).toFixed(6);
  console.log(
    `Quote: ~${estOutSol} SOL via ${venue} (priceImpact ${priceImpactPct.toFixed(
      2
    )}%)`
  );

  // 4) build swap tx, sign & send
  const b64 = await jupSwap(route, keypair.publicKey, {
    restrictDex: restricted || undefined,
  });
  const tx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));
  tx.sign([keypair]);

  const sig = await conn.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    maxRetries: 3,
    preflightCommitment: 'confirmed',
  });
  console.log(`Sent: ${sig} — confirming...`);
  const bh = await conn.getLatestBlockhash('confirmed');
  await conn.confirmTransaction({ signature: sig, ...bh }, 'confirmed');
  console.log(`✅ Success! https://solscan.io/tx/${sig}`);
})().catch((e) => {
  console.error('❌ Error:', e.message || e);
  process.exit(1);
});
