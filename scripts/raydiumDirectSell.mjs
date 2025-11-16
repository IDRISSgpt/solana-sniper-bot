// scripts/raydiumDirectSell.mjs
// Direct Raydium sell for tokens Jupiter can't route.
// - Uses your bot's raydiumSwapRaw helper (string mints + amountInRaw)
// - Tries WSOL first, then USDC
// - Halves size up to 4x if pool rejects
// - Prints the helper's response when no txid so you see the reason

import dotenv from 'dotenv';
dotenv.config();

import { PublicKey } from '@solana/web3.js';
import { getKeypair } from '../bot/utils/wallet.mjs';
import { getPrimaryConnection } from '../bot/utils/rpcRouter.mjs';
import * as Rayd from '../bot/utils/raydiumSwapRaw.mjs';

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybWMo7Z6gx4FaAuT5A5k';

const [mintArg, fracArg = '0.10'] = process.argv.slice(2);
if (!mintArg) {
  console.error('Usage: node scripts/raydiumDirectSell.mjs <mint> [fraction]');
  process.exit(1);
}
const fraction = Math.max(0.0001, Math.min(1, Number(fracArg)));

const keypair = getKeypair();
const wallet = keypair.publicKey;
const connection = getPrimaryConnection('confirmed');

const SLIPPAGE_BPS =
  Number(process.env.SELL_SLIPPAGE_BPS || process.env.RAYDIUM_SLIPPAGE_BPS || 2000);

// ---------- Token-2022 safe balance ----------
async function getLargestTokenBalance(ownerPk, mintPk) {
  const PIDS = [
    new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
    new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'),
  ];
  let best = { ui: 0, dec: 0 };
  for (const pid of PIDS) {
    const res = await connection.getParsedTokenAccountsByOwner(ownerPk, { programId: pid });
    for (const { account } of res.value) {
      const info = account?.data?.parsed?.info;
      if (String(info?.mint) !== mintPk.toBase58()) continue;
      const ui = Number(info?.tokenAmount?.uiAmount ?? 0);
      const dec = Number(info?.tokenAmount?.decimals ?? 0);
      if (ui > best.ui) best = { ui, dec };
    }
  }
  return best;
}
const toBaseUnits = (ui, dec) => Math.floor(Number(ui) * 10 ** dec);

// ---------- main ----------
async function main() {
  // Validate mintArg is a proper public key once (we still pass strings to Raydium)
  const inMintPk = new PublicKey(mintArg);

  const { ui, dec } = await getLargestTokenBalance(wallet, inMintPk);
  if (!ui || ui <= 0) {
    console.error(`[raydiumDirectSell] No balance for ${mintArg}`);
    process.exit(2);
  }

  const sellUi = ui * fraction;
  let amount = toBaseUnits(sellUi, dec);
  if (amount < 1) {
    console.error('[raydiumDirectSell] Computed amount < 1 base unit; aborting.');
    process.exit(3);
  }

  console.log(
    `[raydiumDirectSell] wallet=${wallet.toBase58()} mint=${mintArg} ui=${ui} dec=${dec} selling≈${sellUi}`
  );

  const outMints = [WSOL, USDC]; // try SOL first, then USDC
  let txid = null;

  for (const outMint of outMints) {
    let cur = amount;
    for (let attempt = 1; (typeof attempt!=='undefined' ? attempt : 1) <= 4; (typeof attempt!=='undefined' ? attempt : 1)++) {
      try {
        const res = await Rayd.tryRaydiumRawSwap(
          mintArg,          // mintInStr (string)
          outMint,          // mintOutStr (string)
          cur,              // amountInRaw (base units of input mint)
          {
            slippageBps: SLIPPAGE_BPS,
            // optional flags your helper may accept:
            recordBuy: false,
          }
        );

        // Accept either an object or a plain string
        if (typeof res === 'string') {
          txid = res;
        } else if (res && typeof res.txid === 'string') {
          txid = res.txid;
        } else if (res && typeof res.signature === 'string') {
          txid = res.signature;
        } else {
          console.warn(`[raydiumDirectSell] (typeof attempt!=='undefined' ? attempt : 1) ${(typeof attempt!=='undefined' ? attempt : 1)} (${outMint}) → no txid in response:`);
          console.dir(res, { depth: 5 });
        }

        if (txid) {
          console.log(`[raydiumDirectSell] outMint=${outMint} amountRaw=${cur} slippage=${SLIPPAGE_BPS}bps`);
          console.log(`[raydiumDirectSell] ✅ Sent. https://solscan.io/tx/${txid}`);
          return;
        }
      } catch (e) {
        console.warn(`[raydiumDirectSell] (typeof attempt!=='undefined' ? attempt : 1) ${(typeof attempt!=='undefined' ? attempt : 1)} (${outMint}) failed: ${e?.message || e}`);
      }

      cur = Math.floor(cur / 2);
      if (cur < 1) break;
      console.log(`[raydiumDirectSell] downsizing → amount=${cur}`);
    }
  }

  console.error('[raydiumDirectSell] swap did not return a signature (WSOL and USDC both failed).');
  process.exit(5);
}

main().catch((e) => {
  console.error('[raydiumDirectSell] X', e?.message || e);
  process.exit(1);
});
