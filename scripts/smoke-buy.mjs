// File: scripts/smoke-buy.mjs
// DRY smoke quote for SOL->USDC that adapts to available jupiterV6 exports.
// Order: jupQuoteBuyBaseUnits → quoteAndSwapV6({quoteOnly:true})
import dotenv from 'dotenv';
dotenv.config();

const FORCE_REAL = String(process.env.FORCE_REAL ?? 'false') === 'true';
const DRY_RUN_ENV = String(process.env.DRY_RUN ?? '0');
const EFFECTIVE_DRY_RUN = true; // always dry for this script, regardless of env
console.log(`[smoke-buy] DRY_RUN is forced → ${EFFECTIVE_DRY_RUN}`);

const SOL  = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const AMOUNT_LAMPORTS = 1000; // 0.000001 SOL

function pretty(n){ return typeof n==='string'?n:n?.toString?.() ?? String(n); }

async function tryQuoteWithJupQuote(mod) {
  if (typeof mod.jupQuoteBuyBaseUnits !== 'function') return null;
  console.log('[smoke-buy] Using jupQuoteBuyBaseUnits…');
  return await mod.jupQuoteBuyBaseUnits({
    inMint: SOL,
    outMint: USDC,
    amountLamports: AMOUNT_LAMPORTS,
    slippageBps: Number(process.env.SLIPPAGE_BPS ?? 50),
    onlyDirectRoutes: true,
    restrictIntermediateTokens: true,
  });
}

async function tryQuoteWithQuoteAndSwap(mod) {
  if (typeof mod.quoteAndSwapV6 !== 'function') return null;
  console.log('[smoke-buy] Using quoteAndSwapV6 (quoteOnly)…');
  const res = await mod.quoteAndSwapV6({
    inputMint: SOL,
    outputMint: USDC,
    inAmount: String(AMOUNT_LAMPORTS),
    slippageBps: Number(process.env.SLIPPAGE_BPS ?? 50),
    swapMode: 'ExactIn',
    quoteOnly: true,
    dryRun: true,
    onlyDirectRoutes: true,
    restrictIntermediateTokens: true,
  });
  // normalize
  return res?.quote ?? res;
}

async function main(){
  const mod = await import('../bot/utils/jupiterV6.mjs');
  console.log('[smoke-buy] jupiterV6 exports:', Object.keys(mod));

  let quote;
  try {
    quote = await tryQuoteWithJupQuote(mod);
  } catch (e) {
    console.warn('[smoke-buy] jupQuoteBuyBaseUnits failed → falling back:', e?.message || e);
  }
  if (!quote) {
    quote = await tryQuoteWithQuoteAndSwap(mod);
  }
  if (!quote) throw new Error('No compatible quote function available.');

  const outAmt = quote.outAmount ?? quote.otherAmountThreshold ?? quote.outAmountAtomic ?? 'n/a';
  console.log(`[smoke-buy] ✅ Quote OK: ${AMOUNT_LAMPORTS} lamports SOL → outAmount=${pretty(outAmt)} USDC (quoteOnly)`);
  console.log('[smoke-buy] Done.');
}

main().catch(err => {
  console.error('smoke-buy failed:', err?.message || err);
  process.exit(1);
});
