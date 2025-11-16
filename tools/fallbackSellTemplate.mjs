// tools/fallbackSellTemplate.mjs
import { Connection, PublicKey, Transaction, TransactionInstruction, Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import fs from "fs";

// CONFIG
const RPC = process.env.RPC_URL || "https://mainnet.helius-rpc.com/?api-key=d270f176-edc0-4232-90cf-5aaa781a5af4";
const CONNECTION = new Connection(RPC, "confirmed");

// simple keyloader (same as before)
import { readFileSync } from "fs";
function loadKeypairFromFile(path) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  return Uint8Array.from(raw);
}
const keyPath = process.argv[2];
if (!keyPath) {
  console.error("Usage: node tools/fallbackSellTemplate.mjs <path/to/key.json>");
  process.exit(1);
}
const kp = loadKeypairFromFile(keyPath);
const wallet = Keypair.fromSecretKey(kp);

console.log("Using wallet:", wallet.publicKey.toString());

// ---------- Replace these constants with the traced tx data ----------
const PROGRAM_ID = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
const INSTR_BASE58 = "5jRcjdixRUDX2QFopgoa4UMN4uahC6LRm";

// ACCOUNT_KEYS: keep the exact list from traced tx (pubkey strings + signer/writable flags if you have them)
const ACCOUNT_KEYS = [
  { pubkey: "7oM3hr4rHmJ4mwe7BVdSqmSPkm3tjCYZpLvtiN6muNFz", signer: false, writable: true },
  { pubkey: "7WXFJ2gBbuuAzueG3qGnHgy1eMzigumsBVGNmVJ9rFnv", signer: true, writable: true }, // your wallet in the traced tx
  { pubkey: "ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw", signer: false, writable: false },
  { pubkey: "Cz7LGKdZPpAxonXx23ZYPW3RtDQvjcf17ZDCZEzFpump", signer: false, writable: false },
  { pubkey: "So11111111111111111111111111111111111111112", signer: false, writable: false },
  { pubkey: "6FnnjuvP4UD3q5AdWVr56JTBCdZhAJznBSrUpRpHJhXT", signer: false, writable: true },
  { pubkey: "BLv5tznBkwEvs6HLeEQJpviznnEQwSGc4KDYLttDtxsM", signer: false, writable: true },
  { pubkey: "DMd4wqtR6vKfppgMoxgQ3siST4mbEaqabwgPtKVEBwRX", signer: false, writable: true },
  { pubkey: "E6w89kDP4dA3nEvBzJyqXKo39JckcZxGkRLzVj96TGWM", signer: false, writable: true },
  { pubkey: "G5UZAVbAf46s7cKWoyKu8kYTip9DGTpbLZ2qa9Aq69dP", signer: false, writable: false },
  { pubkey: "BWXT6RUhit9FfJQM3pBmqeFLPYmuxgmyhMGC5sGr8RbA", signer: false, writable: false },
  { pubkey: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", signer: false, writable: false },
  { pubkey: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", signer: false, writable: false },
  { pubkey: "11111111111111111111111111111111", signer: false, writable: false },
  { pubkey: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", signer: false, writable: false },
  { pubkey: "GS4CU59F31iL7aR2Q8zVS8DRrcRnXX1yjQ66TqNVQnaR", signer: false, writable: false },
  { pubkey: "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", signer: false, writable: false },
  { pubkey: "3PVeWLicHrvBU9Pp7BBp6wroFm7fcG7DBP6vDvsQnovG", signer: false, writable: true },
  { pubkey: "4zX8qLS2y35nBbF7yhbQvELyzAuKrDzVZXX5TGnZawu5", signer: false, writable: false },
  { pubkey: "5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx", signer: false, writable: false },
  { pubkey: "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ", signer: false, writable: false },
  { pubkey: "6Wzuv7vLc6Vq8HJcHwwSCE9SKcdJiuoJmJm3EMFkWERN", signer: false, writable: true }
];

// helper maps
function makeAccountMetas(walletPubkeyStr) {
  return ACCOUNT_KEYS.map((a) => {
    const pub = new PublicKey(a.pubkey);
    // treat the wallet signer specially: mark isSigner true only if it equals wallet.publicKey
    const isSigner = a.signer && (a.pubkey === walletPubkeyStr);
    return { pubkey: pub, isSigner: !!isSigner, isWritable: !!a.writable };
  });
}

// helper to check token account balance (returns null if not a token acct)
async function getTokenBalanceOrNull(pubkeyStr) {
  try {
    const pub = new PublicKey(pubkeyStr);
    const res = await CONNECTION.getTokenAccountBalance(pub);
    return res?.value?.amount ? BigInt(res.value.amount) : BigInt(0);
  } catch (e) {
    return null;
  }
}

async function run() {
  try {
    // Allow optional environment variables for preflight expectations:
    // EXPECT_SOURCE = pubkey of the token account the traced instruction expects as source
    // EXPECT_AMT_RAW = integer raw amount (u64) expected to be transferred
    const EXPECT_SOURCE = process.env.EXPECT_SOURCE || "";
    const EXPECT_AMT_RAW = process.env.EXPECT_AMT_RAW ? BigInt(process.env.EXPECT_AMT_RAW) : BigInt(0);
    const SEND = process.env.SEND === "1" || process.env.SEND === "true";

    console.log("Instruction accounts (pubkey,isSigner,isWritable):");
    makeAccountMetas(wallet.publicKey.toString()).forEach((m) => {
      console.log(m.pubkey.toString(), m.isSigner, m.isWritable);
    });

    if (EXPECT_SOURCE) {
      console.log("Checking expected source token account:", EXPECT_SOURCE, "expected raw amt:", EXPECT_AMT_RAW.toString());
      const bal = await getTokenBalanceOrNull(EXPECT_SOURCE);
      if (bal === null) {
        console.warn("WARNING: EXPECT_SOURCE does not look like a token account or doesn't exist (getTokenAccountBalance failed).");
      } else {
        console.log("Source token raw balance:", bal.toString());
        if (bal < EXPECT_AMT_RAW) {
          console.error("ERROR: source token account balance is LESS than the expected transfer amount. Aborting.");
          process.exit(1);
        } else {
          console.log("Source token account has sufficient balance for this traced instruction.");
        }
      }
    } else {
      console.warn("No EXPECT_SOURCE provided. I cannot verify token source balance automatically.");
      console.warn("Set EXPECT_SOURCE=<tokenAccountPubkey> and EXPECT_AMT_RAW=<rawAmount> to auto-validate before sending.");
    }

    // build ix
    const data = bs58.decode(INSTR_BASE58);
    const keys = makeAccountMetas(wallet.publicKey.toString());

    const ix = new TransactionInstruction({
      programId: PROGRAM_ID,
      keys,
      data
    });

    // build tx
    const tx = new Transaction();
    tx.add(ix);
    tx.feePayer = wallet.publicKey;

    const { blockhash } = await CONNECTION.getLatestBlockhash("finalized");
    tx.recentBlockhash = blockhash;

    // sign (so simulation has correct signer)
    tx.sign(wallet);

    // simulate first
    console.log("Simulating transaction (no on-chain send)...");
    const sim = await CONNECTION.simulateTransaction(tx);
    if (sim && sim.value) {
      if (sim.value.err) {
        console.error("Simulation FAILED. Error:", JSON.stringify(sim.value.err));
        console.error("Logs:");
        (sim.value.logs || []).forEach((l) => console.error("  ", l));
        console.error("Aborting send. To proceed, fix the issues (missing ATA / insufficient funds / wrong account flags) and re-run.");
        process.exit(1);
      } else {
        console.log("Simulation SUCCESS. Logs:");
        (sim.value.logs || []).forEach((l) => console.log("  ", l));
      }
    } else {
      console.warn("No simulation result returned, refusing to send.");
      process.exit(1);
    }

    if (!SEND) {
      console.log("SEND not set. Transaction not broadcast. Set environment SEND=1 to actually send the signed transaction.");
      return;
    }

    // send
    console.log("Broadcasting transaction (SEND=1)...");
    const raw = tx.serialize();
    const sig = await CONNECTION.sendRawTransaction(raw, { maxRetries: 3 });
    console.log("fallback tx sent, sig:", sig);

    const res = await CONNECTION.confirmTransaction(sig, "confirmed");
    console.log("confirmation:", res);

  } catch (err) {
    console.error("fallback fail:", err);
  }
}

run();
