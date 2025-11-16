// File: scripts/testRaydiumSwap.mjs

import { Connection, PublicKey } from '@solana/web3.js';
import { getKeypair } from '../bot/utils/wallet.mjs';
import * as raydium from '@raydium-io/raydium-sdk';
import dotenv from 'dotenv';

const {
  buildSimpleSwapTransaction,
  LIQUIDITY_STATE_LAYOUT_V4,
  fetchMultipleInfo,
} = raydium;

dotenv.config();

const RPC_URL = process.env.RPC_URL;
const connection = new Connection(RPC_URL, 'confirmed');
const keypair = getKeypair();

const SOL_MINT = new PublicKey('So11111111111111111111111111111111111111112');
const BONK_MINT = new PublicKey('DezX4kUXUv8P3Qzfdv9dGp6R3FJubDnJMm9wCcE88TFv');

(async () => {
  try {
    console.log('[TEST] 🔍 Fetching Raydium pool keys...');
    const poolKeysList = await fetchMultipleInfo(connection); // ✅ available in v1.3.2

    const matchingPool = poolKeysList.find(
      (pool) =>
        (pool.baseMint.equals(BONK_MINT) && pool.quoteMint.equals(SOL_MINT)) ||
        (pool.quoteMint.equals(BONK_MINT) && pool.baseMint.equals(SOL_MINT))
    );

    if (!matchingPool) {
      console.log('[TEST] ❌ No matching Raydium pool found.');
      return;
    }

    console.log('[TEST] ✅ Matching pool found. Building swap transaction...');

    const result = await buildSimpleSwapTransaction({
      connection,
      poolKeys: matchingPool,
      wallet: {
        publicKey: keypair.publicKey,
        signAllTransactions: async (txs) => txs.map((tx) => {
          tx.sign(keypair);
          return tx;
        }),
        signTransaction: async (tx) => {
          tx.sign(keypair);
          return tx;
        },
      },
      inputMint: SOL_MINT,
      outputMint: BONK_MINT,
      amountIn: 0.01 * 1e9,
      slippage: 20,
      fixedSide: 'in',
    });

    if (!result?.innerTransactions?.length) {
      console.log('[TEST] ❌ No transaction returned by Raydium SDK.');
      return;
    }

    const tx = result.innerTransactions[0].transaction;
    const signature = await connection.sendRawTransaction(tx.serialize(), {
      skipPreflight: true,
    });

    console.log(`[TEST] ✅ Transaction sent: https://solscan.io/tx/${signature}`);
  } catch (err) {
    console.error(`[TEST] ❌ Error during raw Raydium test: ${err.message}`);
  }
})();
