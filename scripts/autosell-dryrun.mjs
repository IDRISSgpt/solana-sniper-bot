// scripts/autosell-dryrun.mjs
import 'dotenv/config';
import { listOpen } from '../tools/positionsStore.mjs';

const TAKE_PROFIT_BPS = Number(process.env.TAKE_PROFIT_BPS ?? 3000);  // +30% default
const STOP_LOSS_BPS   = Number(process.env.STOP_LOSS_BPS   ?? 3000);  // -30% default
const MIN_HOLD_MS     = Number(process.env.SELL_MIN_HOLD_MS ?? 120000); // 2 minutes default

function bps(x) { return (x/100).toFixed(2)+'%'; }
function fmt(n) { return Number.isFinite(+n) ? +(+n).toFixed(8) : n; }

(async () => {
  const open = await listOpen();
  console.log(`open positions: ${open.length}`);

  const now = Date.now();
  for (const p of open.slice(0, 20)) {
    const ageMs = Math.max(0, now - (Date.parse(p.firstAt || 0) || 0));
    const minHoldOk = ageMs >= MIN_HOLD_MS;
    // No live quotes here; just print buy info and gating status
    console.log(`• ${p.symbol || p.mint}
    mint=${p.mint}
    qty=${fmt(p.qty)}  costSol=${fmt(p.costSol)}  avgPriceSol=${fmt(p.avgPriceSol)}
    ageSec=${Math.floor(ageMs/1000)}  minHoldOk=${minHoldOk}
    targets: TP=${bps(TAKE_PROFIT_BPS)}  SL=${bps(STOP_LOSS_BPS)}
    `);
  }
  console.log('Note: This is a dry run (no quotes/routes). If every position is minHoldOk but autosell stays silent, it’s likely blocked by quote/route readiness or rate-limits. We’ll harden those next.');
})();
