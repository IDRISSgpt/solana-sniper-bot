// File: bot/utils/jupRace.mjs
import { quoteV6 /* swapV6 not needed here */ } from './jupiterV6.mjs';
import { VersionedTransaction } from '@solana/web3.js';
import { jFetch } from './http.mjs';
import { withJupQuotaForMint, report429 } from './rateLimiters.mjs';
import { getConnection } from './rpcRouter.mjs';               // ⬅️ use fresh connection per call
import { getKeypair } from './wallet.mjs';
import { trySendAsBundle } from './jitoClient.mjs';
import { restrictDexesFromSlug } from './dexPrefs.mjs';
import { log as _log } from './logger.mjs';

const log = _log || ((...a) => console.log(...a));

const JUPITER_API_URL = process.env.JUP_BASE_URL || 'https://quote-api.jup.ag';
const keypair = getKeypair();

// Jupiter edge/CDN is friendlier with browser-like headers.
const JUP_HEADERS = {
  Origin: 'https://jup.ag',
  'User-Agent': 'Mozilla/5.0',
  Accept: 'application/json',
};

// ─────────────────────────── env toggles / defaults ─────────────────────────
export const JUP_RACE_ENABLED =
  String(process.env.JUP_RACE_ENABLED ?? 'true') === 'true';

export const JUP_RACE_CU_PRICES =
  String(process.env.JUP_RACE_CU_PRICES_ULO ?? '5000,15000,40000')
    .split(',')
    .map(s => Number(s.trim()))
    .filter(n => Number.isFinite(n) && n >= 0);

export const JUP_RACE_HEDGE_DELAY_MS =
  Number(process.env.JUP_RACE_HEDGE_DELAY_MS ?? 120);

// Optionally pre-broadcast all variants as a single Jito bundle to seed relays.
const JUP_RACE_BUNDLE_ALL =
  String(process.env.JUP_RACE_BUNDLE_ALL ?? 'true') === 'true';

// ───────────────────────────── helpers / canon ──────────────────────────────
function canonRestrictDex(restrictDex) {
  if (!restrictDex) return undefined;
  const arr = Array.isArray(restrictDex) ? restrictDex : [restrictDex];
  const out = new Set();
  for (const item of arr) {
    const mapped = restrictDexesFromSlug(item);
    if (mapped && mapped.length) mapped.forEach(x => out.add(x));
    else if (item && String(item).trim()) out.add(String(item).trim());
  }
  return out.size ? Array.from(out) : undefined;
}

function mintFromRoute(route) {
  try {
    if (route?.outputMint) return route.outputMint;
    if (route?.outMint) return route.outMint;
    if (Array.isArray(route?.routePlan) && route.routePlan.length) {
      const last = route.routePlan[route.routePlan.length - 1];
      return last?.swapInfo?.outputMint || last?.outputMint || last?.swapInfo?.outMint || null;
    }
    if (Array.isArray(route?.marketInfos) && route.marketInfos.length) {
      const mi = route.marketInfos[route.marketInfos.length - 1];
      return mi?.outputMint || mi?.outMint || mi?.tokenB?.mint || null;
    }
  } catch {}
  return null;
}

// Build a signed VersionedTransaction from a Jupiter route, with given CU price
async function buildSwapTxFromRoute(route, { slippageBps, cuPriceUlo, restrictDex } = {}) {
  const body = {
    quoteResponse: route,                 // v6: full quote object
    userPublicKey: keypair.publicKey.toBase58(),
    wrapAndUnwrapSol: true,
    dynamicComputeUnitLimit: true,
    slippageBps: Number.isFinite(slippageBps) ? slippageBps : 2000,
    useSharedAccounts: String(process.env.JUP_SHARED_ACCOUNTS ?? 'false') === 'true',
    asLegacyTransaction: false,
    ...(Number(cuPriceUlo) > 0
      ? { computeUnitPriceMicroLamports: Number(cuPriceUlo) }
      : { prioritizationFeeLamports: 'auto' }),
  };

  const canonDex = canonRestrictDex(restrictDex);
  if (canonDex && canonDex.length) body.restrictDexes = canonDex; // tolerated by v6

  const mintHint = mintFromRoute(route);

  const res = await withJupQuotaForMint(mintHint, () =>
    jFetch(`${JUPITER_API_URL}/v6/swap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...JUP_HEADERS },
      body: JSON.stringify(body),
      timeout: Number(process.env.HTTP_TIMEOUT_MS ?? 8000),
      retries: Number(process.env.HTTP_RETRIES ?? 0),
    })
  );

  if (!res.ok) {
    const txt = (await res.text().catch(() => '')).slice(0, 280);
    if (res.status === 429) report429(15000);
    throw new Error(`SWAP_HTTP_${res.status}:${txt}`);
  }

  const json = await res.json();
  if (!json?.swapTransaction) throw new Error('SWAP_NO_TX');

  const tx = VersionedTransaction.deserialize(Buffer.from(json.swapTransaction, 'base64'));
  tx.sign([keypair]);
  return tx;
}

// Send one variant: best-effort Jito (fire-and-forget) + RPC fanout confirm.
async function sendVariantAndConfirm(vtx) {
  try {
    trySendAsBundle([vtx]).catch(() => {});
  } catch {}

  const { broadcastRawTransaction } = await import('./rpcRouter.mjs');
  const sig = await broadcastRawTransaction(vtx, {
    commitment: 'confirmed',
    skipPreflight: false,
    maxRetries: 3,
    fanout: Math.max(1, Number(process.env.RPC_BROADCAST_FANOUT ?? 2)),
  });

  // ⬇️ DO NOT use a module-scoped connection. Grab a fresh one now.
  const conn = getConnection('confirmed');
  const bh = await conn.getLatestBlockhash('confirmed');
  await conn.confirmTransaction({ signature: sig, ...bh }, 'confirmed');
  return sig;
}

/**
 * Race multiple CU-price variants of the same route.
 * Returns the first *confirmed* signature (Promise.any semantics).
 */
export async function jupSwapRace(route, { slippageBps, cuPrices = JUP_RACE_CU_PRICES, restrictDex } = {}) {
  if (!JUP_RACE_ENABLED) {
    const list = Array.isArray(cuPrices) && cuPrices.length ? cuPrices : [15000];
    const mid = list[Math.floor(list.length / 2)] ?? 15000;
    const tx = await buildSwapTxFromRoute(route, { slippageBps, cuPriceUlo: mid, restrictDex });
    return sendVariantAndConfirm(tx);
  }

  const tiers = (Array.isArray(cuPrices) && cuPrices.length) ? cuPrices : [5000, 15000, 40000];

  // Build all variants up front (each build respects mint-aware quota)
  const txs = await Promise.all(
    tiers.map(cu => buildSwapTxFromRoute(route, { slippageBps, cuPriceUlo: cu, restrictDex }))
  ).catch((e) => { throw new Error(`RACE_BUILD_FAILED: ${e?.message || e}`); });

  log(`[RACE] Jupiter variants: CU µlamports = [${tiers.join(', ')}]`, 'RACE');

  if (JUP_RACE_BUNDLE_ALL) {
    trySendAsBundle(txs).catch(() => {});
  }

  const tasks = txs.map((tx, i) => (async () => {
    if (i > 0) await new Promise(r => setTimeout(r, JUP_RACE_HEDGE_DELAY_MS * i));
    return sendVariantAndConfirm(tx);
  })());

  try {
    return await Promise.any(tasks);
  } catch (agg) {
    const errs = Array.isArray(agg?.errors) ? agg.errors.map(e => String(e?.message || e)) : [];
    throw new Error(`RACE_ALL_FAILED: ${errs.join(' | ')}`);
  }
}

/**
 * Convenience helper: do a v6 QUOTE then run the CU-price RACE.
 * Useful for callers that don’t want to worry about v6 shapes.
 */
export async function jupQuoteAndRace({
  inputMint,
  outputMint,
  amountLamports,
  slippageBps,
  cuPrices = JUP_RACE_CU_PRICES,
  restrictDex,
}) {
  const route = await quoteV6({
    inputMint: String(inputMint),
    outputMint: String(outputMint),
    amountLamports: String(amountLamports),
    slippageBps,
    maxAccounts: Number(process.env.PROBE_MAX_ACCOUNTS || 24),
  });

  return jupSwapRace(route, { slippageBps, cuPrices, restrictDex });
}
