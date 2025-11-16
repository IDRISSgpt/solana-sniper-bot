// scripts/holdings-dump.mjs
import 'dotenv/config';
import { getHoldings } from '../bot/utils/holdings.mjs';
import { listOpen, reconcileAll } from '../tools/positionsStore.mjs';

function fmt(n) { return Number.isFinite(n) ? Number(n).toFixed(6) : String(n); }

(async () => {
  try {
    console.log('== holdings-dump ==');

    // 1) Canonical path used by dashboard
    const h = await getHoldings();
    console.log(`[getHoldings] count=${h?.length ?? 0}`);
    for (const r of (h ?? []).slice(0, 5)) {
      console.log(` • ${r.symbol || r.mint} mint=${r.mint} amount=${fmt(r.amount)} estSol=${fmt(r.estSolValue)} buy=${fmt(r.buyAmount)} avgPxSol=${fmt(r.avgPriceSol)}`);
    }

    // 2) Fallback direct store (what the dashboard falls back to)
    try { await reconcileAll(); } catch {}
    const raw = await listOpen();
    console.log(`[positionsStore.listOpen] count=${raw?.length ?? 0}`);
    for (const r of (raw ?? []).slice(0, 5)) {
      console.log(` • ${r.symbol || r.mint} mint=${r.mint} qty=${fmt(r.qty)} costSol=${fmt(r.costSol)} avgPxSol=${fmt(r.avgPriceSol)} venue=${r.venue ?? ''}`);
    }

    // 3) Simple drift check
    const setH = new Set((h ?? []).map(x => x.mint));
    const setR = new Set((raw ?? []).map(x => x.mint));
    const onlyInHoldings = [...setH].filter(m => !setR.has(m));
    const onlyInStore    = [...setR].filter(m => !setH.has(m));
    console.log(`[drift] onlyInHoldings=${onlyInHoldings.length} onlyInStore=${onlyInStore.length}`);
    if (onlyInHoldings.length) console.log('  ↪ onlyInHoldings:', onlyInHoldings.join(', '));
    if (onlyInStore.length)    console.log('  ↪ onlyInStore:', onlyInStore.join(', '));

    console.log('Done.');
  } catch (e) {
    console.error('holdings-dump error:', e?.message || e);
    process.exit(1);
  }
})();
