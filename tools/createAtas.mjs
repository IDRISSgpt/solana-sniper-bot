// tools/createAtas.mjs
import fs from "fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { getOrCreateAssociatedTokenAccount } from "@solana/spl-token";

if (!process.argv[2] || !process.argv[3]) {
  console.error("Usage: node tools/createAtas.mjs <path/to/key.json> <mint1> [mint2 ...]");
  process.exit(1);
}

const keyPath = process.argv[2];
const mints = process.argv.slice(3);
const raw = JSON.parse(fs.readFileSync(keyPath, "utf8"));
const secret = Uint8Array.from(raw);
const wallet = Keypair.fromSecretKey(secret);

const RPC = process.env.RPC_URL || "https://mainnet.helius-rpc.com/?api-key=d270f176-edc0-4232-90cf-5aaa781a5af4";
const conn = new Connection(RPC, "confirmed");

async function main(){
  for (const m of mints){
    const mint = new PublicKey(m);
    console.log("Ensuring ATA for mint:", m);
    const ata = await getOrCreateAssociatedTokenAccount(conn, wallet, mint, wallet.publicKey);
    console.log(" -> ATA created/exists:", ata.address.toBase58());
  }
  console.log("Done.");
  process.exit(0);
}
main().catch(err=>{ console.error(err); process.exit(1); });
