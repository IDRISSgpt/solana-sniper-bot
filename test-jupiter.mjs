// test-jupiter.mjs
import dotenv from 'dotenv';
dotenv.config();

import { Connection, PublicKey, Keypair } from '@solana/web3.js';
import fs from 'fs';
import jupiterModule from '@jup-ag/core';

const { Jupiter } = jupiterModule; // No RouteMap export needed for this test

const RPC_URL = process.env.RPC_URL;
const connection = new Connection(RPC_URL, 'confirmed');

const keypair = Keypair.fromSecretKey(
  new Uint8Array(JSON.parse(fs.readFileSync('./keypair.json')))
);

const inputMint = 'So11111111111111111111111111111111111111112'; // Wrapped SOL
const outputMint = 'EASsy9hntycZku3SE5i7uh5fku39AMVSLEr7oBVMA1Pj'; // Test token
const amount = 0.01 * 1e9; // 0.01 SOL in lamports

(async () => {
  try {
    const jupiter = await Jupiter.load({
      connection,
      cluster: 'mainnet-beta',
      user: keypair,
    });

    const routes = await jupiter.computeRoutes({
      inputMint: new PublicKey(inputMint),
      outputMint: new PublicKey(outputMint),
      amount,
      slippage: 1,
      forceFetch: true,
    });

    if (!routes || routes.routesInfos.length === 0) {
      console.log('❌ No route found. Token may not be tradable or is too illiquid.');
    } else {
      console.log('✅ Route found via Jupiter:');
      console.dir(routes.routesInfos[0], { depth: null });
    }
  } catch (err) {
    console.error('❌ Jupiter test failed:', err.message);
  }
})();
