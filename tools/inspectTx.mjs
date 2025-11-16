// tools/inspectTx.mjs
import 'dotenv/config';
import { Connection, PublicKey } from '@solana/web3.js';

if (process.argv.length < 3) {
  console.error('Usage: node tools/inspectTx.mjs <TX_SIG> [RPC_URL]');
  process.exit(1);
}

const txSig = process.argv[2];
const RPC_ARG = process.argv[3];

/** choose RPC: explicit arg > RPC_URL env > first entry of RPC_URLS env > helius built URL > fallback */
const envRpc = process.env.RPC_URL || (process.env.RPC_URLS && process.env.RPC_URLS.split(',')[0]);
const heliusRpc = process.env.HELIUS_API_KEY ? `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}` : null;
const RPC = RPC_ARG || envRpc || heliusRpc || 'https://api.mainnet-beta.solana.com';

const maybeToBase58 = (k) => {
  try {
    return typeof k === 'string' ? k : (k?.toBase58 ? k.toBase58() : JSON.stringify(k));
  } catch {
    return String(k);
  }
};

(async () => {
  try {
    console.log('Using RPC:', RPC);
    const conn = new Connection(RPC, 'confirmed');

    // request transaction (support versioned transactions)
    const tx = await conn.getTransaction(txSig, { maxSupportedTransactionVersion: 1 });

    if (!tx) {
      console.error('No transaction found for', txSig);
      process.exit(2);
    }

    console.log('--- Basic info ---');
    console.log('slot:', tx.slot);
    console.log('blockTime:', tx.blockTime);
    console.log('signatures:', tx.transaction?.signatures ?? tx.signatures ?? []);

    // get accountKeys from whichever message shape is present
    let accountKeys = [];
    // legacy transaction: tx.transaction.message.accountKeys
    if (tx.transaction && tx.transaction.message && tx.transaction.message.accountKeys) {
      accountKeys = tx.transaction.message.accountKeys;
    // versioned transaction v0: tx.transaction.messageV0?.accountKeys or tx.transaction.message?.accountKeys for some versions
    } else if (tx.transaction && tx.transaction.messageV0 && tx.transaction.messageV0.accountKeys) {
      accountKeys = tx.transaction.messageV0.accountKeys;
    } else if (tx.transaction && tx.transaction.message && tx.transaction.message.accountKeys) {
      accountKeys = tx.transaction.message.accountKeys;
    } else if (Array.isArray(tx.meta?.loadedAddresses?.readonly)? tx.meta.loadedAddresses.readonly : false) {
      // fallback: try meta.loadedAddresses (not typical)
      accountKeys = [];
    }

    // normalize to strings
    const accountKeysStr = accountKeys.map(k => maybeToBase58(k));

    console.log('\n--- Message account keys (accounts touched) ---');
    if (accountKeysStr.length === 0) {
      // fallback: print accounts referenced in meta.postTokenBalances / preTokenBalances
      const keysFromMeta = new Set();
      (tx.meta?.postTokenBalances || []).forEach(b => keysFromMeta.add(b.accountIndex));
      (tx.meta?.preTokenBalances || []).forEach(b => keysFromMeta.add(b.accountIndex));
      if (accountKeysStr.length === 0 && tx.meta?.logMessages) {
        console.log('(no accountKeys array found in message; continuing with logs/meta)');
      } else {
        console.log('(no account keys found)');
      }
    } else {
      accountKeysStr.forEach((k, i) => {
        console.log(`${i}: ${k}`);
      });
    }

    // Helper to resolve programId for an instruction object that references indices
    const resolveProgramId = (progIndex) => {
      if (accountKeys[progIndex]) return maybeToBase58(accountKeys[progIndex]);
      return String(progIndex);
    };

    console.log('\n--- Top-level Instructions ---');
    // top-level instruction array may be at message.instructions or messageV0.instructions
    const topInstructions = (tx.transaction?.message?.instructions) ||
                            (tx.transaction?.messageV0?.instructions) ||
                            (tx.transaction?.message?.instructions) || [];
    if (!topInstructions || topInstructions.length === 0) {
      console.log('(no top-level instructions found in transaction.message*)');
    } else {
      topInstructions.forEach((ix, i) => {
        // ix.programIdIndex is the common compact representation — fallback to programId if present
        const programId = ix.programIdIndex !== undefined ? resolveProgramId(ix.programIdIndex) :
                        (ix.programId ? maybeToBase58(ix.programId) : 'unknown');
        const accounts = (ix.accounts || []).map(a => (accountKeys[a] ? maybeToBase58(accountKeys[a]) : String(a)));
        console.log(`instr[${i}] programId=${programId} accounts=[${accounts.join(', ')}] dataLen=${ix.data?.length ?? ix.data ? ix.data.length : 0}`);
      });
    }

    if (tx.meta?.innerInstructions && tx.meta.innerInstructions.length) {
      console.log('\n--- Inner instructions (from meta.innerInstructions) ---');
      tx.meta.innerInstructions.forEach((block, idx) => {
        console.log(`inner block ${idx} (index ${block.index}):`);
        block.instructions.forEach((ix, i) => {
          // inner ix usually has programIdIndex and accounts indices into message.accountKeys
          const prog = ix.programIdIndex !== undefined ? resolveProgramId(ix.programIdIndex) : (ix.programId ? maybeToBase58(ix.programId) : 'unknown');
          const accts = (ix.accounts || []).map(a => (accountKeys[a] ? maybeToBase58(accountKeys[a]) : String(a)));
          console.log(`  inner[${i}] programId=${prog} accounts=[${accts.join(', ')}] dataLen=${ix.data?.length ?? 0}`);
        });
      });
    } else {
      console.log('\n(no inner instructions present)');
    }

    console.log('\n--- Post token balances ---');
    (tx.meta?.postTokenBalances || []).forEach(b => {
      console.log(`${b.accountIndex} mint=${b.mint} ui=${b.uiTokenAmount?.uiAmount} owner=${b.owner}`);
    });

    console.log('\n--- Pre token balances ---');
    (tx.meta?.preTokenBalances || []).forEach(b => {
      console.log(`${b.accountIndex} mint=${b.mint} ui=${b.uiTokenAmount?.uiAmount} owner=${b.owner}`);
    });

    console.log('\n--- Logs ---');
    (tx.meta?.logMessages || []).forEach(l => console.log(l));

    console.log('\n--- Raw tx meta keys (helpful if accountKeys empty) ---');
    if (!accountKeysStr.length && tx.meta) {
      if (tx.meta.loadedAddresses) {
        console.log('meta.loadedAddresses:', JSON.stringify(tx.meta.loadedAddresses, null, 2));
      }
      if (tx.meta.logMessages && tx.meta.logMessages.length === 0) {
        console.log('(no logs)');
      }
    }

    console.log('\nDone. Paste the programId= lines and the Logs block here and I will identify the DEX/program used.');
  } catch (err) {
    console.error('Error inspecting tx:', err);
    process.exit(3);
  }
})();
