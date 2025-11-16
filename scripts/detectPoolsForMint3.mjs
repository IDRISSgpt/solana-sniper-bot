#!/usr/bin/env node
// tools/detectPoolsForMint3.mjs
// Usage: node tools/detectPoolsForMint3.mjs <MINT>

import { Connection, PublicKey } from "@solana/web3.js";

const MINT = process.argv[2];
if (!MINT) {
  console.error("Usage: node tools/detectPoolsForMint3.mjs <MINT>");
  process.exit(2);
}
const RPC_URL = process.env.RPC_URL || "https://mainnet.helius-rpc.com/?api-key=d270f176-edc0-4232-90cf-5aaa781a5af4";
const conn = new Connection(RPC_URL, "confirmed");

async function run() {
  try {
    console.log("Inspecting mint:", MINT);
    console.log("Using RPC:", RPC_URL, "\n");

    const mintKey = new PublicKey(MINT);
    const largest = await conn.getTokenLargestAccounts(mintKey);
    if (!largest || !largest.value || !largest.value.length) {
      console.log("No token accounts found for mint.");
      return;
    }

    console.log(`Found ${largest.value.length} largest token accounts (showing all):\n`);

    for (const entry of largest.value) {
      const ta = entry.address.toString();
      const amountRaw = entry.amount; // base units string
      // parsed account to get 'owner' (wallet that owns tokens)
      const parsed = await conn.getParsedAccountInfo(new PublicKey(ta));
      const p = parsed && parsed.value && parsed.value.data && parsed.value.data.parsed ? parsed.value.data.parsed : null;
      let parsedOwner = p ? p.info.owner : "(unknown)";
      // check whether parsedOwner is a program (executable)
      let ownerExecutable = false;
      try {
        if (parsedOwner && parsedOwner !== "(unknown)") {
          const ownerAccount = await conn.getAccountInfo(new PublicKey(parsedOwner));
          ownerExecutable = ownerAccount ? !!ownerAccount.executable : false;
        }
      } catch(e) {
        // ignore errors
      }

      console.log(`- tokenAccount: ${ta}`);
      console.log(`    tokenAccount.uiAmount (raw): ${amountRaw}`);
      console.log(`    parsed.owner (wallet owning tokens): ${parsedOwner}`);
      console.log(`    parsed.mint (from token account): ${p ? p.info.mint : MINT}`);
      console.log(`    tokenAccount.executable: ${parsed && parsed.value ? parsed.value.executable : "unknown"}`);
      console.log(`    tokenAccount.owner program: ${parsed && parsed.value ? parsed.value.owner.toString() : "unknown"}  (owner.executable=${ownerExecutable})`);
      console.log(`    solscan tokenAccount: https://solscan.io/account/${ta}`);
      console.log(`    solscan owner(wallet or program): https://solscan.io/account/${parsedOwner}`);
      console.log("");
    }

    console.log("If a tokenAccount.owner (the wallet owning tokens) is executable=true, that token account is owned by a program (likely an AMM vault).");
    console.log("If parsed.owner is a wallet and owner.executable=false for that wallet, liquidity appears to be in wallets (no indexed AMM vault).");
  } catch (err) {
    console.error("Error:", err);
    process.exit(1);
  }
}

run();
