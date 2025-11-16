// File: scripts/jup-probe.mjs
import 'dotenv/config';
import { listOpen } from '../tools/positionsStore.mjs';
import { getPrimaryConnection } from '../bot/utils/rpcRouter.mjs';

const JUP_BASE = process.env.JUP_BASE_URL || 'https://quote-api.jup.ag';
const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const TIMEOUT_MS = Number(process.env.JUP_TIMEOUT_MS ?? 5000);
const SELL_ALLOW_2HOP = String(process.env.SELL_ALLOW_2HOP ?? 'true') === 'true';

// Respect SELL_ONLY_DEXES / JUP_ONLY_DEXES
function mapDexSlugToJupNames(slug) {
  const x = String(slug || '').toLowerCase();
  if (x.includes('pump'))    return 'Pump';
  if (x.includes('meteora')) return 'Meteora,Meteora DLMM';
  if (x.includes('raydium')) return 'Raydium';
  if (x.includes('orca'))    return 'Orca';
  return '';
}
function canonicalOnlyDexes(csv) {
  if (!csv) return '';
  const uniq = new Set();
  for (const part of csv.split(/[,\s]+/).map(s => s.trim()).filter(Boolean)) {
    const mapped = mapDexSlugToJupNames(part);
    if (mapped) mapped.split(',').forEach(n => uniq.add(n.trim()));
  }
  return Array.from(uniq).join(',');
}
const ONLY_DEXES = canonicalOnlyDexes(String(process.env.SELL_ONLY_DEXES ?? process.env.JUP_ONLY_DEXES ?? ''));

const HEADERS = {
  Accept: 'application/json',
  Origin: 'https://jup.ag',
  'User-Agent': 'sniper-probe/1.1',
  ...(process.env.JUP_API_KEY ? { 'x-api-key': process.env.JUP_API_KEY } : {}),
};

function abortable(ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, cancel: () => clearTimeout(t) };
}

function uiToRawString(uiAmount, decimals) {
  if (!Number.isFinite(uiAmount) || uiAmount <= 0 || !Number.isInteger(decimals)) return '0';
  const s = String(uiAmount);
  const [i, f = ''] = s.split('.');
  const frac = (f + '0'.repeat(decimals)).slice(0, decimals);
  const rawStr = (i.replace(/^0+/, '') || '0') + frac;
  return rawStr.replace(/^0+/, '') || '0';
}

function fmt(n) { return Number.isFinite(+n) ? +(+n).toFixed(8) : n; }

async function getDecimals(mint, connection) {
  try {
    const info = await connection.getParsedAccountInfo(mint, 'confirmed');
    const dec = info?.value?.data?.parsed?.info?.decimals;
    return Number.isFinite(Number(dec)) ? Number(dec) : 6;
  } catch {
    return 6;
  }
}

async function quote({ inputMint, outputMint, amount, onlyDirectRoutes, restrictIntermediateTokens, onlyDexes }) {
  const qs = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(amount),
    swapMode: 'ExactIn',
    slippageBps: String(process.env.HOLDINGS_JUP_SLIPPAGE_BPS ?? 200),
    asLegacyTransaction: 'false',
    onlyDirectRoutes: onlyDirectRoutes ? 'true' : 'false',
    restrictIntermediateTokens: restrictIntermediateTokens ? 'true' : 'false',
    maxAccounts: '64',
  });
  if (onlyDexes) qs.append('onlyDexes', onlyDexes);

  const url = `${JUP_BASE}/swap/v1/quote?${qs.toString()}`;
  const { signal, cancel } = abortable(TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers: HEADERS, signal });
    const status = r.status;
    if (!r.ok) {
      let body = null;
      try { body = await r.text(); } catch {}
      return { ok: false, status, error: body || `HTTP_${status}` };
    }
    const j = await r.json();
    if (j?.errorCode || j?.error) {
      return { ok: false, status, error: j.errorCode || j.error };
    }
    const routes = Array.isArray(j?.data) ? j.data.length : (j ? 1 : 0);
    return { ok: true, status: 200, routes };
  } catch (e) {
    return { ok: false, status: 0, error: (e?.name === 'AbortError') ? 'TIMEOUT' : (e?.message || String(e)) };
  } finally {
    cancel();
  }
}

function pickTestRaw(qty, decimals) {
  // Try to avoid "amount too small" while not spamming huge amounts:
  // at least 1 token; up to 10% of position; cap at 100k tokens to keep routes reasonable.
  const ui = Math.max(1, Math.min(qty * 0.10, qty));
  return uiToRawString(ui, decimals);
}

(async () => {
  const connection = getPrimaryConnection('confirmed');
  const open = await listOpen();
  console.log(`open positions: ${open.length}`);

  const sample = open.slice(0, 25);
  for (const p of sample) {
    const mint = p.mint;
    const decimals = await getDecimals(mint, connection);
    const raw = pickTestRaw(Number(p.qty || 0), decimals);

    // Skip empties
    if (!raw || raw === '0') {
      console.log(`${p.symbol || mint} qty=${fmt(p.qty)} :: { ok:false, error:'NO_AMOUNT' }`);
      continue;
    }

    const levels = [
      { name: 'A', desc: 'direct+restricted+onlyDexes', onlyDirectRoutes: true,  restrictIntermediateTokens: true,  onlyDexes: ONLY_DEXES },
      { name: 'B', desc: '2hop+open+onlyDexes',        onlyDirectRoutes: !SELL_ALLOW_2HOP ? true : false, restrictIntermediateTokens: false, onlyDexes: ONLY_DEXES },
      { name: 'C', desc: '2hop+open+allDexes',         onlyDirectRoutes: !SELL_ALLOW_2HOP ? true : false, restrictIntermediateTokens: false, onlyDexes: '' },
      { name: 'D', desc: '→USDC (allDexes)',           onlyDirectRoutes: !SELL_ALLOW_2HOP ? true : false, restrictIntermediateTokens: false, onlyDexes: '', to: USDC },
    ];

    const out = [];
    for (const L of levels) {
      const r = await quote({
        inputMint: mint,
        outputMint: L.to || WSOL,
        amount: raw,
        onlyDirectRoutes: L.onlyDirectRoutes,
        restrictIntermediateTokens: L.restrictIntermediateTokens,
        onlyDexes: L.onlyDexes
      });
      out.push(`${L.name}:${r.ok ? r.routes : (r.error || r.status)}`);
      // quick short-circuit: if C shows routes>0 we know valuation/sell can work with our broadened settings
    }

    console.log(`${p.symbol || mint} qty=${fmt(p.qty)} rawTest=${raw} d=${decimals} :: ${out.join(' | ')}`);
  }
})();
