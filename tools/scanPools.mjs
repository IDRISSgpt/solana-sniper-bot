// tools/scanPools.mjs
// Scans your current holdings for DEX pairs on allowed venues (meteora, raydium, orca, pump)
// Uses global fetch (Node 18+). Adjust thresholds if too strict.

import { fileURLToPath } from 'url';
import path from 'path';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ALLOWED = new Set(['meteora','raydium','orca','pump']);
let minLiqUsd = 1000;      // reduce to 100 if you want more matches
let minVol24hUsd = 1000;   // reduce to 10 if you want more matches

function unique(arr){ return [...new Set(arr)]; }

async function main(){
  // load holdings util from your repo
  const { getHoldings } = await import(path.join(__dirname, '..', 'bot', 'utils', 'holdings.mjs'));
  const holdings = await getHoldings();
  const mints = unique(holdings.filter(h=>Number(h.amount) > 0).map(h=>h.mint));

  const out = [];
  for(const mint of mints){
    try{
      const url = `https://api.dexscreener.com/latest/dex/tokens/${mint}`;
      const res = await fetch(url);
      if(!res.ok) {
        // console.error('no dexscreener for', mint, res.status);
        continue;
      }
      const json = await res.json();
      const pairs = json.pairs || [];
      const hits = pairs.filter(p => (p.chainId === 'solana' || p.chainId === 'Solana') && ALLOWED.has((p.dexId||'').toLowerCase()));
      for (const p of hits){
        const liq = Number(p.liquidity?.usd || 0);
        const vol = Number(p.volume?.h24 || 0);
        if(liq >= minLiqUsd && vol >= minVol24hUsd){
          out.push({
            mint,
            dex: (p.dexId||'').toLowerCase(),
            base: p.baseToken?.symbol || p.baseToken?.address?.slice(0,6),
            quote: p.quoteToken?.symbol || p.quoteToken?.address?.slice(0,6),
            liqUsd: Math.round(liq),
            vol24h: Math.round(vol),
            pairAddress: p.pairAddress || p.pair
          });
        }
      }
    } catch(e){
      // ignore single failures
    }
  }

  out.sort((a,b) => (b.liqUsd - a.liqUsd) || (b.vol24h - a.vol24h));
  if(out.length === 0){
    console.log('No matching pools found with current thresholds.');
    console.log('Try lowering minLiqUsd to 100 and minVol24hUsd to 10 at top of script and re-run.');
    process.exit(0);
  }
  console.table(out.slice(0,25));
  console.log('If you want, paste the top row(s) here and I will produce the exact env lines to test a sell.');
}

main().catch(e=>{ console.error(e); process.exit(1); });
