// node scripts/sell_probe.mjs <MINT> <TOKEN_AMOUNT> <ENTRY_PRICE_SOL> <TP_PCT> <SL_PCT> [SLIPPAGE_BPS]
// Example: node scripts/sell_probe.mjs 9...Mint 12345.6789 0.0004 30 -30 2500
// Notes:
// - Uses Jupiter public APIs (quote + tokens) read-only.
// - TOKEN_AMOUNT is in *whole tokens* (not raw units). We fetch decimals.

import { setTimeout as sleep } from 'timers/promises';

const [,, MINT, AMT_STR, ENTRY_SOL_STR, TP_STR, SL_STR, SLIP_STR] = process.argv;
if (!MINT || !AMT_STR || !ENTRY_SOL_STR || !TP_STR || !SL_STR) {
  console.error('Usage: node scripts/sell_probe.mjs <MINT> <TOKEN_AMOUNT> <ENTRY_PRICE_SOL> <TP_PCT> <SL_PCT> [SLIPPAGE_BPS]');
  process.exit(1);
}
const TOKEN_AMT = Number(AMT_STR);
const ENTRY_SOL = Number(ENTRY_SOL_STR);
const TP = Number(TP_STR);      // e.g., 30
const SL = Number(SL_STR);      // e.g., -30
const SLIPPAGE_BPS = Number(SLIP_STR ?? 2000); // default 20%
const SOL = 'So11111111111111111111111111111111111111112';

const j = async (u) => {
  const r = await fetch(u, { headers: { 'user-agent': 'curl/8', 'accept': 'application/json' }});
  if (!r.ok) throw new Error(`HTTP ${r.status} ${await r.text()}`);
  return r.json();
};

try {
  const tok = await j(`https://tokens.jup.ag/token/${MINT}`);
  const dec = tok?.decimals ?? 9;
  const amountRaw = BigInt(Math.floor(TOKEN_AMT * 10 ** dec));
  // Small sanity quote (if your amount is tiny or huge, try 50% of wallet):
  const url = `https://quote-api.jup.ag/swap/v1/quote?inputMint=${encodeURIComponent(MINT)}&outputMint=${SOL}&amount=${amountRaw}&slippageBps=${SLIPPAGE_BPS}&onlyDirectRoutes=false`;
  const q = await j(url);

  if (!q?.data?.length) {
    console.log(`NO_ROUTE — Jupiter has no route token→SOL for amount=${TOKEN_AMT} (dec=${dec})`);
    process.exit(2);
  }

  const route = q.data[0];
  const outRaw = BigInt(route.outAmount);
  const outSol = Number(outRaw) / 1e9;

  const pnlPct = ((outSol / (TOKEN_AMT * ENTRY_SOL)) - 1) * 100;
  const hitTP = pnlPct >= TP;
  const hitSL = pnlPct <= SL;

  console.log(JSON.stringify({
    mint: MINT,
    tokenAmount: TOKEN_AMT,
    entryPriceSOL: ENTRY_SOL,
    estProceedsSOL: outSol,
    estPnlPct: Number(pnlPct.toFixed(2)),
    hitTP, hitSL,
    slippageBps: SLIPPAGE_BPS,
    routeSummary: {
      inAmount: route.inAmount,
      outAmount: route.outAmount,
      priceImpactPct: route.priceImpactPct,
      otherFees: route.otherAmountThreshold ?? null
    }
  }, null, 2));
} catch (e) {
  console.error('probe_error:', e.message);
  process.exit(1);
}
