// scripts/jupCanRoute.mjs
// Check if a token can be routed to SOL via Jupiter v6 (strict → wide)

import dotenv from "dotenv"; dotenv.config();
import {PublicKey} from "@solana/web3.js";
import {getPrimaryConnection} from "../bot/utils/rpcRouter.mjs";
import {jFetch} from "../bot/utils/http.mjs";
import {withJupQuota, report429} from "../bot/utils/rateLimiters.mjs";const JUP = (process.env.JUP_BASE_URL || 'https://lite-api.jup.ag').replace(/\/\/+$/,'');
const JUP_BASE_URL = JUP;
const JUPITER_API_URL = JUP;
const WSOL = "So11111111111111111111111111111111111111112";
const ONLY_DEXES = encodeURIComponent("Raydium,Meteora,Meteora DLMM");

const [mintArg, fracArg="0.10"] = process.argv.slice(2);
if (!mintArg) { console.error("Usage: node scripts/jupCanRoute.mjs <mint> [fraction]"); process.exit(1); }

const owner = new PublicKey(process.env.WALLET_ADDRESS);
const connection = getPrimaryConnection("confirmed");
const fraction = Math.max(0.0001, Math.min(1, Number(fracArg)));

function toBaseUnits(ui, d){ return Math.floor(Number(ui) * (10 ** d)); }
function hasRoute(q){ return q && Number(q.outAmount||0)>0 && Array.isArray(q.routePlan) && q.routePlan.length>0; }
function fmt(n, d=6){ return Number(n).toLocaleString(undefined,{maximumFractionDigits:d}); }

async function getBalanceAndDecimals(mint) {
  const PID = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
  let best = { ui:0, dec:0 };
  for (const programId of PID) {
    const res = await connection.getParsedTokenAccountsByOwner(owner,{ programId:new PublicKey(programId) });
    for (const {account} of res.value){
      const info = account?.data?.parsed?.info;
      if (String(info?.mint) !== mint) continue;
      const ui = Number(info?.tokenAmount?.uiAmount ?? 0);
      const dec = Number(info?.tokenAmount?.decimals ?? 0);
      if (ui > best.ui) best = { ui, dec };
    }
  }
  return best;
}

async function quote(amount, strictFirst=true){
  const slippageBps = Number(process.env.SELL_SLIPPAGE_BPS || 2000);
  if (strictFirst){
    const url = `${JUP}/swap/v1/quote?inputMint=${mintArg}&outputMint=${WSOL}&amount=${amount}&slippageBps=${slippageBps}&onlyDirectRoutes=true&onlyDexes=${ONLY_DEXES}&restrictIntermediateTokens=true&maxAccounts=64`;
    try { const q = await withJupQuota(() => jFetch(url)); if (hasRoute(q)) return {q, mode:"strict"}; } catch(e){ if (String(e?.status)==="429") report429("quote-strict"); }
  }
  const wide = `${JUP}/swap/v1/quote?inputMint=${mintArg}&outputMint=${WSOL}&amount=${amount}&slippageBps=${slippageBps}&onlyDirectRoutes=false&restrictIntermediateTokens=false&maxAccounts=128`;
  const q = await withJupQuota(() => jFetch(wide));
  if (hasRoute(q)) return {q, mode:"wide"};
  return null;
}

(async () => {
  const {ui, dec} = await getBalanceAndDecimals(mintArg);
  if (!ui){ console.error("No balance for that mint."); process.exit(2); }
  const wantUi = ui * fraction;
  let amount = toBaseUnits(wantUi, dec);
  console.log(`[route-check] balance=${fmt(ui)} (dec=${dec}), trying fraction=${fraction} → baseUnits=${amount}`);

  // try shrinking up to 3x if needed
  for (let i=0;i<4;i++){
    const res = await quote(amount, i===0);
    if (res){
      const outUi = Number(res.q.outAmount)/(10**9);
      const legs = res.q.routePlan?.map(p => p.swapInfo?.label).filter(Boolean).join(" → ");
      console.log(`[route-check] ${res.mode} OK | out≈ ${fmt(outUi,6)} SOL | legs: ${legs||"?"}`);
      process.exit(0);
    }
    amount = Math.floor(amount/2);
    if (amount<1) break;
  }
  console.error("[route-check] No route (strict or wide), even after downsizing.");
  process.exit(3);
})();
