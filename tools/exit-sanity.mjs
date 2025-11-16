#!/usr/bin/env node
import dotenv from 'dotenv'; dotenv.config();
import { getHoldings } from '../bot/utils/holdings.mjs';

const TP = Number(process.env.TAKE_PROFIT_PCT ?? 6);
const SL = Number(process.env.STOP_LOSS_PCT ?? -6);

function pct(cur, avg){ if (!(avg>0)) return 0; return ((cur-avg)/avg)*100; }

(async () => {
  const rows = await getHoldings();
  if (!rows.length) { console.log('no holdings'); process.exit(0); }

  for (const h of rows) {
    const symbol = h.symbol || h.mint.slice(0,6);
    const avg = Number(h.avgPriceSol || 0);
    const est = Number(h.estSolValue || 0) / Math.max(1, Number(h.amount || 1)); // est per-unit if we can
    const p = pct(est, avg);
    const wantTP = p >= TP;
    const wantSL = p <= SL;

    console.log(`- ${symbol} ${h.mint}`);
    console.log(`  avg=${avg.toFixed(8)} est=${est ? est.toFixed(8) : '0'} pnl=${p.toFixed(2)}% qty=${h.amount}`);
    console.log(`  shouldTP=${wantTP} shouldSL=${wantSL} venue=${h.venue || 'n/a'}`);
  }
})();
