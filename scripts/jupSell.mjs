// scripts/jupSell.mjs
// Sell a percentage OR a UI amount of a token into SOL via Jupiter v6.
// Use --ui <amount> to sell an exact human-readable amount.
// DRY_RUN=1 to preview route without sending.

import dotenv from 'dotenv';
dotenv.config();

import { VersionedTransaction, PublicKey } from '@solana/web3.js';
import { getKeypair } from '../bot/utils/wallet.mjs';
import { log } from '../bot/utils/logger.mjs';
import { jFetch } from '../bot/utils/http.mjs';
import { withJupQuota, report429 } from '../bot/utils/rateLimiters.mjs';
import { getPrimaryConnection, broadcastRawTransaction } from '../bot/utils/rpcRouter.mjs';

const JUP = (process.env.JUP_BASE_URL || 'https://lite-api.jup.ag').replace(/\/\/+$/,'');
const WSOL = 'So11111111111111111111111111111111111111112';
const ONLY_DEXES_STRICT = 'Raydium,Meteora,Meteora DLMM';

const KNOWN = {
  USDC: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
  BONK: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' },
};

// ----------------- CLI parsing -----------------
function parseArgs(argv) {
  const out = { flags: {}, positionals: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = (i + 1 < argv.length && !argv[i + 1].startsWith('-')) ? argv[++i] : true;
      out.flags[key] = val;
    } else {
      out.positionals.push(a);
    }
  }
  return out;
}

const { flags, positionals } = parseArgs(process.argv.slice(2));
const [symOrMintPos = 'USDC', fracArgPos = '0.25'] = positionals;

// allow either positional or flags; flags take precedence
const inputArg = flags.mint || flags.token || symOrMintPos;
const fractionArg = flags.fraction ?? fracArgPos;     // string or number
const uiArg = flags.ui !== undefined ? Number(flags.ui) : undefined; // number (sell this many tokens)

// sanitize
const fractionPos = Math.max(0.0001, Math.min(1, Number(fractionArg)));
const inputMint = (KNOWN[inputArg]?.mint || inputArg).trim();

const keypair = getKeypair();
const wallet = keypair.publicKey;
const connection = getPrimaryConnection('confirmed');

// -------------- Helpers ----------------
async function getLargestTokenBalanceAndDecimals(ownerPk, mintPk) {
  const PROGRAM_IDS = [
    new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
    new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'),
  ];
  let best = { uiAmount: 0, decimals: 0, pubkey: null, raw: 0 };

  for (const programId of PROGRAM_IDS) {
    const res = await connection.getParsedTokenAccountsByOwner(ownerPk, { programId });
    for (const { pubkey, account } of res.value) {
      const info = account?.data?.parsed?.info;
      if (!info) continue;
      if (String(info?.mint) !== mintPk.toBase58()) continue;
      const amt = info?.tokenAmount;
      const ui = Number(amt?.uiAmount ?? 0);
      const dec = Number(amt?.decimals ?? 0);
      const raw = Number(amt?.amount ?? 0);
      if (ui > best.uiAmount) best = { uiAmount: ui, decimals: dec, pubkey, raw };
    }
  }
  return best;
}

function toBaseUnits(uiAmount, decimals) {
  const pow = 10 ** decimals;
  return Math.floor(Number(uiAmount) * pow);
}

function hasRoute(q) {
  return q && Number(q.outAmount || 0) > 0 && Array.isArray(q.routePlan) && q.routePlan.length > 0;
}

async function jupQuote(inputMint, amount, { onlyDirectRoutes = false, restrictIntermediateTokens = true, maxAccounts = 64, slippageBps = 300 } = {}) {
  const url =
    `${JUP}/swap/v1/quote` +
    `?inputMint=${inputMint}` +
    `&outputMint=${WSOL}` +
    `&amount=${encodeURIComponent(String(amount))}` +
    `&slippageBps=${slippageBps}` +
    `&onlyDirectRoutes=${onlyDirectRoutes}` +
    `&restrictIntermediateTokens=${restrictIntermediateTokens}` +
    `&maxAccounts=${maxAccounts}` +
    (onlyDirectRoutes ? `&onlyDexes=${encodeURIComponent(ONLY_DEXES_STRICT)}` : '');
  return withJupQuota(() => jFetch(url));
}

async function getQuote(inputMint, amount, { strictFirst = true } = {}) {
  const _slip = Number(process.env.SELL_SLIPPAGE_BPS || 300);
  if (strictFirst) {
    try {
      const q = await jupQuote(inputMint, amount, { onlyDirectRoutes: true, restrictIntermediateTokens: true, maxAccounts: 64, slippageBps: _slip });
      if (hasRoute(q)) return q;
    } catch (e) {
      if (String(e?.status) === '429') report429('quote-strict');
      if (String(e?.error || e?.message).includes('TOKEN_NOT_TRADABLE')) {
        const err = new Error('JUP_TOKEN_NOT_TRADABLE');
        err.meta = { detail: e?.error || e?.message || JSON.stringify(e) };
        throw err;
      }
    }
  }
  try {
    const q = await jupQuote(inputMint, amount, { onlyDirectRoutes: false, restrictIntermediateTokens: false, maxAccounts: 128, slippageBps: _slip });
    if (hasRoute(q)) return q;
    return null;
  } catch (e) {
    if (String(e?.status) === '429') report429('quote-wide');
    if (String(e?.error || e?.message).includes('TOKEN_NOT_TRADABLE')) {
      const err = new Error('JUP_TOKEN_NOT_TRADABLE');
      err.meta = { detail: e?.error || e?.message || JSON.stringify(e) };
      throw err;
    }
    throw e;
  }
}

async function dumpTopHoldersAndPrograms(mintPk) {
  console.log('\n=== DIAGNOSTIC: top token accounts + owners (open in Solscan) ===\n');
  const largest = await connection.getTokenLargestAccounts(mintPk);
  for (const { address, amount } of largest.value) {
    const acctInfo = await connection.getParsedAccountInfo(address);
    const owner = acctInfo?.value?.data?.parsed?.info?.owner || '(unknown)';
    const rawAmount = Number(amount?.amount ?? 0);
    console.log(`- tokenAccount: ${address}`);
    console.log(`    owner: ${owner}`);
    console.log(`    raw: ${rawAmount}`);
    console.log(`    solscan: https://solscan.io/account/${address}`);
    console.log(`    owner (solscan): https://solscan.io/account/${owner}`);
  }
  console.log('\n(If Owner is a DEX program/pool vault, Jupiter may not have a route; consider direct pool swap.)\n');
}

// -------------- Main -------------------
async function main() {
  const mintPk = new PublicKey(inputMint);
  const { uiAmount: balanceUi, decimals } = await getLargestTokenBalanceAndDecimals(wallet, mintPk);

  if (!balanceUi || balanceUi <= 0) {
    console.error(`[SELL] No balance for ${inputMint}.`);
    process.exit(2);
  }

  // Decide fraction from --ui or fallback to fraction
  let fraction;
  if (uiArg !== undefined && !Number.isNaN(uiArg)) {
    fraction = Math.max(0.0001, Math.min(1, uiArg / balanceUi));
    log(`[SELL] Using --ui=${uiArg}. Wallet balance=${balanceUi}. Computed fraction=${fraction.toFixed(8)}.`);
  } else {
    fraction = Math.max(0.0001, Math.min(1, Number(fractionPos)));
    log(`[SELL] Using fraction=${fraction}. Wallet balance=${balanceUi}.`);
  }

  const sellUi = balanceUi * fraction;
  let amount = toBaseUnits(sellUi, decimals);
  if (amount < 1) {
    console.error(`[SELL] Computed amount < 1 base unit; aborting.`);
    process.exit(3);
  }

  log(`[SELL] Preparing… mint=${inputMint} wallet=${wallet.toBase58()} decimals=${decimals} amount(base)=${amount}`);

  // Try quote(s) with shrinking
  let quote = null;
  let attempts = 0;
  let curAmount = amount;
  const MAX_SHRINKS = 6;
  while (attempts < (MAX_SHRINKS + 1)) {
    attempts++;
    try {
      quote = await getQuote(inputMint, String(curAmount), { strictFirst: attempts === 1 });
    } catch (err) {
      if (err?.message === 'JUP_TOKEN_NOT_TRADABLE') {
        console.error('[SELL] Jupiter reports TOKEN_NOT_TRADABLE.');
        await dumpTopHoldersAndPrograms(mintPk);
        process.exit(10);
      }
      throw err;
    }
    if (quote) break;

    curAmount = Math.floor(Number(curAmount) / 2);
    if (curAmount < 1) break;
    log(`[SELL] No route yet; retrying with smaller amount=${curAmount} (shrink ${attempts}/${MAX_SHRINKS})…`);
  }

  if (!quote) {
    console.error(`[SELL] No tradable route from ${inputMint} → SOL (after widening / smaller size).`);
    await dumpTopHoldersAndPrograms(mintPk);
    process.exit(4);
  }

  // DRY RUN mode: show summary and stop
  if (process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true') {
    console.log('[SELL] DRY_RUN enabled. Not sending swap.');
    console.log('Route summary:', {
      inAmount: quote.inAmount,
      outAmount: quote.outAmount,
      slippageBps: quote.slippageBps,
      hops: quote.routePlan?.length ?? 0,
      priceImpactPct: quote.priceImpactPct,
    });
    return;
  }

  // Send swap via Jupiter
  const prioritizationFeeLamports = Number(process.env.JUP_CU_PRICE_ULO || 0) || undefined;
  const swapBody = {
    quoteResponse: quote,
    userPublicKey: wallet.toBase58(),
    wrapAndUnwrapSol: true,
    dynamicComputeUnitLimit: true,
    asLegacyTransaction: false,
    prioritizationFeeLamports,
  };

  let swapResp;
  try {
    swapResp = await withJupQuota(() =>
      jFetch(`${JUP}/swap/v1/swap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(swapBody),
      })
    );
  } catch (e) {
    if (String(e?.status) === '429') report429('swap');
    throw e;
  }

  const swapTxB64 = swapResp?.swapTransaction;
  if (!swapTxB64) {
    console.error(`[SELL] Jupiter returned no swapTransaction.`);
    process.exit(5);
  }

  const raw = Buffer.from(swapTxB64, 'base64');
  const vtx = VersionedTransaction.deserialize(raw);
  vtx.sign([keypair]);

  const sig = await broadcastRawTransaction(vtx, {
    skipPreflight: process.env.SKIP_PREFLIGHT_SENDS === 'true',
    maxRetries: 0,
  });

  log(`[SELL] ✅ Sent. https://solscan.io/tx/${sig}`);
  console.log(sig);
}

main().catch((err) => {
  console.error(`[SELL] X`, err?.message || err);
  if (err?.meta) console.error('META:', err.meta);
  process.exit(1);
});
