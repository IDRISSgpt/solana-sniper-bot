#!/usr/bin/env node
// tools/traceTxPrograms.mjs
// Usage: RPC_URL env (optional), node tools/traceTxPrograms.mjs <SIG>

import { Connection, clusterApiUrl, PublicKey } from "@solana/web3.js";

const sig = process.argv[2];
if (!sig) {
  console.error("Usage: node tools/traceTxPrograms.mjs <SIG>");
  process.exit(2);
}

const RPC_URL = process.env.RPC_URL || "https://mainnet.helius-rpc.com/?api-key=d270f176-edc0-4232-90cf-5aaa781a5af4";
const conn = new Connection(RPC_URL, "confirmed");

const KNOWN = {
  // best-effort mapping (verify in Solscan/GitHub)
  // add more mappings here as you discover them
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL": "Associated Token Program (AToken)",
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA": "pAMM / pAMM-Bay style AMM (candidate - check Solscan/GitHub)",
  "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ": "pAMM / fee program (candidate)",
  "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH": "Aggregator / custom swap program (candidate)",
  // System and common program ids:
  "11111111111111111111111111111111": "System Program",
  "ComputeBudget111111111111111111111111111111": "Compute Budget Program"
};

async function run() {
  try {
    console.log("Using RPC:", RPC_URL);
    console.log("--- fetching parsed transaction ---\n");
    const tx = await conn.getParsedTransaction(sig, { commitment: 'confirmed', encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 });
    if (!tx) {
      console.error("No transaction found or not parsed by RPC. Try other RPC or 'getTransaction' with raw JSON.");
      process.exit(1);
    }

    console.log("--- Basic info ---");
    console.log("slot:", tx.slot);
    if (tx.blockTime) console.log("blockTime:", tx.blockTime);
    console.log("signatures:", tx.transaction.signatures);
    console.log("");

    // top-level account keys
    console.log("--- Message account keys (accounts touched) ---");
    const keys = tx.transaction.message.accountKeys;
    keys.forEach((k, i) => {
      // k may be object or string depending on web3 version/format
      const pub = typeof k === "string" ? k : k.pubkey?.toString?.() || k.toString();
      console.log(`${i}: ${pub}`);
    });
    console.log("");

    // inner instructions programId list
    const programSet = new Set();
    if (tx.meta && tx.meta.innerInstructions) {
      console.log("--- Inner instructions (from meta.innerInstructions) ---");
      tx.meta.innerInstructions.forEach((blk, idx) => {
        console.log(`inner block ${idx} (index ${blk.index}):`);
        blk.instructions.forEach((instr, i) => {
          const p = instr.programId && instr.programId.toString ? instr.programId.toString() : instr.programId;
          programSet.add(p);
          console.log(`  inner[${i}] programId=${p} accounts=[${(instr.accounts || []).join(", ")}] dataLen=${instr.data ? instr.data.length : 0}`);
        });
      });
      console.log("");
    } else {
      console.log("No meta.innerInstructions present.");
      console.log("");
    }

    // token balances (pre/post)
    if (tx.meta) {
      if (tx.meta.postTokenBalances && tx.meta.postTokenBalances.length) {
        console.log("--- Post token balances ---");
        tx.meta.postTokenBalances.forEach((b, i) => {
          console.log(`${i} mint=${b.mint} ui=${b.uiTokenAmount.uiAmount} owner=${b.owner || b.accountIndex}`);
        });
        console.log("");
      }
      if (tx.meta.preTokenBalances && tx.meta.preTokenBalances.length) {
        console.log("--- Pre token balances ---");
        tx.meta.preTokenBalances.forEach((b, i) => {
          console.log(`${i} mint=${b.mint} ui=${b.uiTokenAmount.uiAmount} owner=${b.owner || b.accountIndex}`);
        });
        console.log("");
      }
    }

    // Logs
    if (tx.meta && tx.meta.logMessages) {
      console.log("--- Logs ---");
      tx.meta.logMessages.forEach((l) => console.log(l));
      console.log("");
    } else {
      console.log("No meta.logMessages present.");
      console.log("");
    }

    // program summary
    if (programSet.size) {
      console.log("--- Program IDs observed (deduped) ---");
      for (const p of programSet) {
        const label = KNOWN[p] ? KNOWN[p] : "unknown (open in Solscan/GitHub)";
        console.log(`${p} -> ${label}`);
        console.log(`  Solscan program link: https://solscan.io/account/${p}`);
      }
    } else {
      console.log("No inner program IDs discovered.");
    }

    console.log("\n--- How to verify ---");
    console.log("- Open program IDs above in Solscan and click 'Program' / 'Source' / 'Verified' tabs.");
    console.log("- Search the program ID on GitHub (repo / IDLs) to find SDK/IDL.");
    console.log("");
  } catch (err) {
    console.error("Error:", err);
    process.exit(1);
  }
}

run();
