// File: bot/utils/getRaydiumLpOnchain.mjs

import pkg from "@raydium-io/raydium-sdk";
const { AmmV4, MAINNET_PROGRAM_ID } = pkg;

import { PublicKey } from "@solana/web3.js";
import * as rpc from "./rpcRouter.mjs"; // ✅ use existing RPC pool

export default async function getRaydiumLpOnchain(mint) {
  try {
    const connection = rpc.getConnection(); // ✅ hedged connection
    const pools = await AmmV4.fetchAllPools(connection, MAINNET_PROGRAM_ID.AmmV4);

    let best = 0;

    for (const pool of pools) {
      const m = String(mint);
      if (
        pool?.baseMint?.toBase58?.() === m ||
        pool?.quoteMint?.toBase58?.() === m ||
        pool?.lpMint?.toBase58?.() === m
      ) {
        const base = Number(pool?.baseReserve?.toString?.() || 0);
        const quote = Number(pool?.quoteReserve?.toString?.() || 0);
        best = Math.max(best, (base + quote) / 1e9);
      }
    }

    return best || 0;
  } catch {
    return 0;
  }
}
