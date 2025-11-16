// tools/detectPoolsForMint2.mjs
import dotenv from 'dotenv';
dotenv.config();
import { Connection, PublicKey } from '@solana/web3.js';

const RPC = process.env.RPC_URLS?.split(',')[0] || `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY||''}`;
const conn = new Connection(RPC, 'confirmed');

if (process.argv.length < 3) {
  console.error('Usage: node tools/detectPoolsForMint2.mjs <MINT>');
  process.exit(1);
}
const mint = process.argv[2];

async function prettyAmount(amountStr, decimals=0) {
  try {
    const a = BigInt(amountStr);
    if (decimals === 0) return a.toString();
    return (Number(a) / Math.pow(10, decimals)).toString();
  } catch { return amountStr; }
}

async function main() {
  console.log(`Inspecting mint: ${mint}\nRPC: ${RPC}\n`);
  const mintPk = new PublicKey(mint);

  const largest = await conn.getTokenLargestAccounts(mintPk);
  if (!largest || !largest.value || largest.value.length === 0) {
    console.log('No largest token accounts found.');
    return;
  }

  console.log(`Found ${largest.value.length} largest token accounts (showing all):\n`);

  for (const v of largest.value) {
    const taPk = new PublicKey(v.address);
    const amount = v.amount;
    // parsed token account to see owner (owner of token account = wallet owning tokens)
    const parsed = await conn.getParsedAccountInfo(taPk);
    const taInfo = parsed?.value;
    let ownerWallet = '(unknown)';
    let mintFromAccount = '(unknown)';
    let tokenAccountExecutable = false;
    if (taInfo) {
      tokenAccountExecutable = !!taInfo.executable;
      try {
        const parsedData = taInfo.data?.parsed?.info;
        ownerWallet = parsedData?.owner ?? '(unknown)';
        mintFromAccount = parsedData?.mint ?? '(unknown)';
      } catch (e) {}
    }
    // Also fetch the program that owns the token account (this is the account.owner field)
    const rawAcc = await conn.getAccountInfo(taPk);
    const ownerProgram = rawAcc?.owner?.toBase58() ?? '(unknown)';
    const ownerProgramExec = rawAcc?.executable || false;

    console.log(`- tokenAccount: ${taPk.toBase58()}`);
    console.log(`    tokenAccount.uiAmount (raw): ${amount}`);
    console.log(`    parsed.owner (wallet owning tokens): ${ownerWallet}`);
    console.log(`    parsed.mint (from token account): ${mintFromAccount}`);
    console.log(`    tokenAccount.executable: ${tokenAccountExecutable}`);
    console.log(`    tokenAccount.owner program: ${ownerProgram}  (owner.executable=${ownerProgramExec})`);
    console.log(`    solscan tokenAccount: https://solscan.io/account/${taPk.toBase58()}`);
    console.log(`    solscan owner(wallet or program): https://solscan.io/account/${ownerWallet}`);
    console.log('');
  }

  console.log('If "tokenAccount.owner program" is NOT the Token Program (Tokenkeg...), and owner.executable=true, this token account is owned by a program (likely an AMM vault).');
  console.log('If tokenAccount.owner program is Tokenkeg... and parsed.owner is a wallet, liquidity appears to be in wallets (no indexed AMM vault).');
}

main().catch((e)=> { console.error(e); process.exit(1); });
