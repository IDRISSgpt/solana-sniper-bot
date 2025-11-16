import { sendWithJitoFallback } from '../bot/utils/sendTx.mjs';
import { addComputeBudgetIxns } from '../bot/utils/feeTuner.mjs';
// scripts/sellFull.mjs
// Sell up to 100% of your balance for the given mint → WSOL/SOL using Jupiter.
// Usage:
//   node scripts/sellFull.mjs <MINT|solscan-url> [--slip=2000] [--pct=100] [--dry]
// Examples:
//   node scripts/sellFull.mjs 3Pae4VvntSrbWM8n2bV3CzCHC4TyrfJE7PWHtFcbFU9J
//   node scripts/sellFull.mjs <MINT> --pct=50   // sell half
//   node scripts/sellFull.mjs <MINT> --slip=2500
//   node scripts/sellFull.mjs <MINT> --dry      // only show estimate, no swap

import dotenv from 'dotenv';
dotenv.config();

import { Connection, VersionedTransaction, PublicKey } from '@solana/web3.js';

import { getKeypair } from '../bot/utils/wallet.mjs';
import { jFetch } from '../bot/utils/http.mjs';
import { withJupQuota, report429, isJupCooling } from '../bot/utils/rateLimiters.mjs';

// --------------------------- Config / ENV ---------------------------------
const RPC_URL = process.env.RPC_URL || 'https://api.mainnet-beta.solana.com';const JUP = (process.env.JUP_BASE_URL || 'https://lite-api.jup.ag').replace(/\/\/+$/,'');
const JUP_BASE_URL = JUP;
const JUPITER_API_URL = JUP;
const connection = new Connection(RPC_URL, 'confirmed');
const keypair = getKeypair();

const WSOL = 'So11111111111111111111111111111111111111112';

const JUP_SHARED_ACCOUNTS = String(process.env.JUP_SHARED_ACCOUNTS ?? 'false') === 'true';
const MAX_SELL_IMPACT_PCT = Number(process.env.MAX_SELL_IMPACT_PCT ?? 40);
const SELL_VENUE_ORDER = String(process.env.SELL_VENUE_ORDER ?? 'Jupiter,Meteora,Raydium')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

const TOKEN_KEG = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const TOKEN_2022_DEFAULT = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const TOKEN_2022 = (() => {
  try {
    const raw = String(process.env.TOKEN_2022 || '')
      .normalize('NFKC')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .trim();
    return new PublicKey(raw || TOKEN_2022_DEFAULT);
  } catch { return new PublicKey(TOKEN_2022_DEFAULT); }
})();

// --------------------------- CLI args -------------------------------------
const [, , mintArg, ...rest] = process.argv;
if (!mintArg) {
  console.error('Usage: node scripts/sellFull.mjs <MINT|solscan-url> [--slip=2000] [--pct=100] [--dry]');
  process.exit(1);
}
const flags = Object.fromEntries(
  rest.map(s => {
    const m = String(s).match(/^--([^=]+)=?(.*)$/);
    return m ? [m[1], m[2] || true] : [s, true];
  })
);
const SELL_SLIPPAGE_BPS = Number(flags.slip ?? process.env.SELL_SLIPPAGE_BPS ?? 2000);
const PCT = Math.max(0, Math.min(100, Number(flags.pct ?? 100)));
const DRY = Boolean(flags.dry);
const JUP_CU_PRICE_ULO =
  Number.isFinite(Number(process.env.JUP_CU_PRICE_ULO))
    ? Number(process.env.JUP_CU_PRICE_ULO)
    : Number(process.env.JUP_CU_PRICE ?? 40000);

// --------------------------- Helpers --------------------------------------
function sanitizeForMint(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function extractMint(str) {
  const cleaned = sanitizeForMint(str);
  const m = cleaned.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/);
  return m ? m[0] : null;
}
function safePublicKey(input) {
  const mint = extractMint(input);
  if (!mint) return null;
  try { return new PublicKey(mint); } catch { return null; }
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
    (Number(json.outAmount ?? 0) > 0 ||
      (Array.isArray(json.routePlan) && json.routePlan.length > 0))
  ) {
    return json;
  }
  return null;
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

// Robust on-chain balance lookup (Token-2019 + Token-2022; mint filter + program scans)
async function getTokenBalanceBaseUnits(mintPk) {
  const owner = keypair.publicKey;

  let total = 0n;
  let decimals = 0;
  let hitsKeg = 0;
  let hits22 = 0;

  // by mint (Tokenkeg fast path)
  try {
    const res = await connection.getParsedTokenAccountsByOwner(owner, { mint: mintPk }, 'confirmed');
    for (const acc of res.value) {
      const ta = acc?.account?.data?.parsed?.info?.tokenAmount;
      if (!ta) continue;
      total += BigInt(ta.amount);
      decimals = ta.decimals ?? decimals;
      hitsKeg++;
    }
  } catch {}

  // program scan (Tokenkeg)
  if (total === 0n) {
    try {
      const resKeg = await connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_KEG }, 'confirmed');
      for (const acc of resKeg.value) {
        const info = acc?.account?.data?.parsed?.info;
        if (!info || info.mint !== mintPk.toBase58()) continue;
        const ta = info.tokenAmount;
        if (!ta) continue;
        total += BigInt(ta.amount);
        decimals = ta.decimals ?? decimals;
        hitsKeg++;
      }
    } catch {}
  }

  // program scan (Token-2022)
  try {
    const res22 = await connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_2022 }, 'confirmed');
    for (const acc of res22.value) {
      const info = acc?.account?.data?.parsed?.info;
      if (!info || info.mint !== mintPk.toBase58()) continue;
      const ta = info.tokenAmount;
      if (!ta) continue;
      total += BigInt(ta.amount);
      decimals = ta.decimals ?? decimals;
      hits22++;
    }
  } catch {}

  console.log(`[sellFull] balance probe hits: tokenkeg=${hitsKeg} token22=${hits22}`);
  return { amount: total, decimals };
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

  if (isJupCooling()) await new Promise(r => setTimeout(r, 250));

  const url = `${JUP}/swap/v1/quote?${qs.toString()}`;
  const res = await withJupQuota(() => jFetch(url, { timeout: 8000, retries: 1 }));
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 280);
    if (res.status === 429) report429(15000);
    throw new Error(`QUOTE_HTTP_${res.status}:${body}`);
  }
  const json = await res.json();
  return pickFirstRoute(json);
}

async function jupSwap(route, { restrictDex } = {}) {
  const body = {
    quoteResponse: route,
    userPublicKey: keypair.publicKey.toBase58(),
    wrapAndUnwrapSol: true,
    dynamicComputeUnitLimit: true,
    slippageBps: SELL_SLIPPAGE_BPS,
    useSharedAccounts: JUP_SHARED_ACCOUNTS,
    asLegacyTransaction: false,
    ...(JUP_CU_PRICE_ULO > 0
      ? { computeUnitPriceMicroLamports: JUP_CU_PRICE_ULO }
      : { prioritizationFeeLamports: 'auto' }),
  };
  if (restrictDex) body.restrictDexes = Array.isArray(restrictDex) ? restrictDex : [restrictDex];

  const res = await withJupQuota(() =>
    jFetch(`${JUP}/swap/v1/swap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeout: 10000,
      retries: 1,
    })
  );
  if (!res.ok) {
    const bodyTxt = (await res.text().catch(() => '')).slice(0, 280);
    if (res.status === 429) report429(15000);
    throw new Error(`SWAP_HTTP_${res.status}:${bodyTxt}`);
  }
  const json = await res.json();
  if (!json?.swapTransaction) throw new Error('SWAP_NO_TX');

  const tx = VersionedTransaction.deserialize(Buffer.from(json.swapTransaction, 'base64'));
  tx.sign([keypair]);

  const sig = await connection.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    maxRetries: 3,
    preflightCommitment: 'confirmed',
  });

  const bh = await connection.getLatestBlockhash();
  await connection.confirmTransaction({ signature: sig, ...bh }, 'confirmed');

  return sig;
}

// --------------------------- Main -----------------------------------------
(async () => {
  try {
    const mintPk = safePublicKey(mintArg);
    if (!mintPk) throw new Error('Invalid mint input');

    // 1) balance
    const { amount: baseUnits, decimals } = await getTokenBalanceBaseUnits(mintPk);
    if (baseUnits <= 0n) {
      console.error('[sellFull] No token balance to sell.');
      process.exit(2);
    }

    // 2) compute sell amount
    const toSell = (baseUnits * BigInt(Math.round(PCT * 100))) / 10000n; // pct with 2 decimals
    if (toSell <= 0n) {
      console.error('[sellFull] Computed 0 amount to sell at given pct.');
      process.exit(2);
    }
    console.log(
      `[sellFull] Selling ${PCT}% of balance (${(Number(toSell) / 10 ** (decimals || 0)).toFixed(8)} tokens; base=${toSell.toString()}; dec=${decimals}) with slippage=${SELL_SLIPPAGE_BPS}bps…`
    );

    // 3) quote with fallback if impact too high/no route
    let route = await jupQuote({ inMint: mintPk.toBase58(), outMint: WSOL, amount: toSell });
    let venue = 'Jupiter';
    let restrictDex = undefined;

    const tooHighImpact = (r) => {
      const pct = Number(r?.priceImpactPct ?? 0) * 100;
      return Number.isFinite(pct) && pct > MAX_SELL_IMPACT_PCT;
    };

    if (!route || tooHighImpact(route)) {
      if (route && tooHighImpact(route)) {
        const pct = Number(route.priceImpactPct) * 100;
        console.log(`[sellFull] Quote impact ${pct.toFixed(2)}% > cap ${MAX_SELL_IMPACT_PCT}% — trying restricted venues…`);
      } else {
        console.log('[sellFull] No general route yet — trying restricted venues…');
      }

      for (const v of SELL_VENUE_ORDER) {
        const vx = v.toLowerCase();
        try {
          if (vx.startsWith('meteora')) {
            const r = await jupQuote({
              inMint: mintPk.toBase58(),
              outMint: WSOL,
              amount: toSell,
              onlyDexes: 'Meteora,Meteora DLMM',
            });
            if (r) { route = r; venue = 'Meteora'; restrictDex = ['Meteora', 'Meteora DLMM']; break; }
          } else if (vx.startsWith('raydium')) {
            const r = await jupQuote({
              inMint: mintPk.toBase58(),
              outMint: WSOL,
              amount: toSell,
              onlyDexes: 'Raydium',
            });
            if (r) { route = r; venue = 'Raydium'; restrictDex = ['Raydium']; break; }
          } else if (vx === 'jupiter') {
            const r = await jupQuote({ inMint: mintPk.toBase58(), outMint: WSOL, amount: toSell });
            if (r) { route = r; venue = 'Jupiter'; restrictDex = undefined; break; }
          }
        } catch (e) {
          console.log(`[sellFull] fallback ${v} failed: ${e?.message || e}`);
        }
      }
    }

    if (!route) {
      console.error('[sellFull] No sell route from Jupiter.');
      process.exit(3);
    }

    const estOutSol = Number(route.outAmount ?? 0) / 1e9;
    const impactPct = Number(route?.priceImpactPct ?? 0) * 100;
    console.log(`[sellFull] Quote ok via ${venue} → est out ≈ ${estOutSol.toFixed(6)} SOL (impact ${impactPct.toFixed(2)}%)`);

    if (DRY) {
      console.log('[sellFull] --dry specified, not sending swap.');
      process.exit(0);
    }

    // 4) swap
    const sig = await jupSwap(route, { restrictDex });
    console.log(`✅ Sold. Tx: ${sig}`);
    console.log(`   https://solscan.io/tx/${sig}`);
  } catch (e) {
    console.error(`[sellFull] Error: ${e.message}`);
    process.exit(1);
  }
})();
