// File: scripts/sell.mjs (patched)
// Usage:
//   node scripts/sell.mjs <mint|symbol|url> [fraction]
// Examples:
//   node scripts/sell.mjs 9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E 100%
//   node scripts/sell.mjs WIF 50%
//   node scripts/sell.mjs https://solscan.io/token/8rWQDhktodDA2WP5b1o241taN2sujxCUGrrJ3JnZpump 25

import dotenv from 'dotenv';
dotenv.config({ override: true });

import { autoSellToken } from '../bot/utils/autoSellREST.mjs';
import { getHoldings } from '../bot/utils/holdings.mjs';

function usage() {
  console.log('Usage: node scripts/sell.mjs <mint|symbol|url> [fraction]');
  console.log('  fraction can be 0–1 (fraction) or a percent like 25 or 25%');
}

function parseFractionLike(v, fallback = 1) {
  if (!v) return fallback;
  const s = String(v).trim();
  if (!s) return fallback;
  const n = parseFloat(s.replace('%', ''));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  const asFrac = s.includes('%') || n > 1 ? n / 100 : n;
  return Math.max(0, Math.min(1, asFrac));
}

function sanitizeForMint(text) {
  if (text == null) return '';
  return String(text)
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function resolveMint(arg) {
  const s = sanitizeForMint(arg);

  // Accept Solscan/Phantom/Explorer URLs: .../(token|address)/<base58>
  const urlMint = s.match(/(?:token|address)\/([1-9A-HJ-NP-Za-km-z]{32,44})/i)?.[1];
  if (urlMint) return urlMint;

  // Strict base58 token mint (avoid ambiguous A-Za-z0-9)
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return s;

  // Try symbol lookup from holdings
  const rows = await getHoldings().catch(() => []);
  if (!rows || !rows.length) {
    throw new Error('No holdings loaded (symbol resolution requires holdings). Try passing a mint address.');
  }
  const lower = s.toLowerCase();
  const candidates = rows.filter(r => {
    const sym = String(r.symbol || '').toLowerCase();
    return sym === lower || sym.startsWith(lower);
  });
  if (candidates.length === 0) {
    throw new Error(`Could not resolve "${s}" to a mint (no matching symbol in holdings).`);
  }
  // Prefer the one with the largest balance
  candidates.sort((a, b) => (Number(b.balance || 0) - Number(a.balance || 0)));
  const chosen = candidates[0];
  if (!chosen.mint) throw new Error(`Holding for symbol "${s}" has no mint.`);
  return chosen.mint;
}

(async () => {
  const [,, arg, fracArg] = process.argv;
  if (!arg) {
    usage();
    process.exit(1);
  }
  const fraction = parseFractionLike(fracArg || '100%');
  try {
    const mint = await resolveMint(arg);
    console.log(`[sell] Resolved target = ${mint} (fraction=${fraction})`);
    const r = await autoSellToken(mint, fraction);
    if (!r?.ok) {
      console.error('[sell] Failed:', r?.reason || r?.error || 'SELL_FAILED');
      process.exit(2);
    }
    console.log('[sell] OK txid:', r.txid);
  } catch (e) {
    console.error('[sell] Error:', e?.message || String(e));
    process.exit(3);
  }
})();
