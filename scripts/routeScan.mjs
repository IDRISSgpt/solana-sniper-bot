// scripts/routeScan.mjs
// Lists wallet token balances and checks if each can route to SOL via Jupiter v6.
// Uses strict (direct + venue-restricted) first, then wide; downsizes if needed.

import dotenv from "dotenv"; dotenv.config();
import { PublicKey } from "@solana/web3.js";
import { getPrimaryConnection } from "../bot/utils/rpcRouter.mjs";
import { jFetch } from "../bot/utils/http.mjs";
import { withJupQuota, report429 } from "../bot/utils/rateLimiters.mjs";const JUP = (process.env.JUP_BASE_URL || 'https://lite-api.jup.ag').replace(/\/\/+$/,'');
const JUP_BASE_URL = JUP;
const JUPITER_API_URL = JUP;
const WSOL = "So11111111111111111111111111111111111111112";
const ONLY_DEXES = encodeURIComponent("Raydium,Meteora,Meteora DLMM");

const owner = new PublicKey(process.env.WALLET_ADDRESS);
const connection = getPrimaryConnection("confirmed");
const fraction = Number(process.argv[2] ?? "0.10"); // default: try 10% of each balance

function toBaseUnits(ui, d) { return Math.floor(Number(ui) * 10 ** d); }
function hasRoute(q){ return q && Number(q.outAmount||0)>0 && Array.isArray(q.routePlan) && q.routePlan.length>0; }
function fmt(n, d=6){ return Number(n).toLocaleString(undefined,{maximumFractionDigits:d}); }

async function getBalances(){
  const PIDS = [
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", // SPL Token
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", // Token-2022
  ];
  const out = new Map(); // mint -> { ui, dec }
  for (const pid of PIDS){
    const res = await connection.getParsedTokenAccountsByOwner(owner, { programId:new PublicKey(pid) });
    for (const { account } of res.value) {
      const info = account?.data?.parsed?.info;
      const mint = String(info?.mint);
      const ui = Number(info?.tokenAmount?.uiAmount ?? 0);
      const dec = Number(info?.tokenAmount?.decimals ?? 0);
      if (ui > 0) {
        const cur = out.get(mint);
        if (!cur || ui > cur.ui) out.set(mint, { ui, dec });
      }
    }
  }
  return [...out.entries()].map(([mint, v]) => ({ mint, ...v })).sort((a,b)=>b.ui-a.ui);
}

async function quote(mint, amount, strictFirst=true){
  const slippageBps = Number(process.env.SELL_SLIPPAGE_BPS || 2000); // 2%
  if (strictFirst){
    const strictUrl =
      `${JUP}/swap/v1/quote?inputMint=${mint}&outputMint=${WSOL}&amount=${amount}` +
      `&slippageBps=${slippageBps}&onlyDirectRoutes=true&onlyDexes=${ONLY_DEXES}` +
      `&restrictIntermediateTokens=true&maxAccounts=64`;
    try { const q = await withJupQuota(()=>jFetch(strictUrl)); if (hasRoute(q)) return { q, mode:"strict" }; }
    catch(e){ if (String(e?.status)==="429") report429("quote-strict"); }
  }
  const wideUrl =
    `${JUP}/swap/v1/quote?inputMint=${mint}&outputMint=${WSOL}&amount=${amount}` +
    `&slippageBps=${slippageBps}&onlyDirectRoutes=false&restrictIntermediateTokens=false&maxAccounts=128`;
  const q = await withJupQuota(()=>jFetch(wideUrl));
  if (hasRoute(q)) return { q, mode:"wide" };
  return null;
}

(async () => {
  const bals = await getBalances();
  const results = [];
  for (const { mint, ui, dec } of bals){
    let wantUi = ui * Math.max(0.0001, Math.min(1, fraction));
    let amount = toBaseUnits(wantUi, dec);
    if (amount < 1) amount = 1;

    let res = null, attempts = 0, cur = amount;
    while (attempts < 4 && !res){
      attempts++;
      res = await quote(mint, cur, attempts===1);
      if (!res){ cur = Math.floor(cur/2); if (cur < 1) break; }
    }

    if (res){
      const outSol = Number(res.q.outAmount) / 1e9;
      const legs = res.q.routePlan?.map(p=>p.swapInfo?.label).filter(Boolean).join(" → ") || "?";
      results.push({ mint, balance: fmt(ui,6), dec, tryFrac: fraction, mode: res.mode, outSol: fmt(outSol,6), legs });
    } else {
      results.push({ mint, balance: fmt(ui,6), dec, tryFrac: fraction, mode: "none", outSol: "-", legs: "-" });
    }
  }

  // Pretty print: routable first
  results.sort((a,b)=> (a.mode==="none") - (b.mode==="none"));
  console.table(results.slice(0, 25));
})();
