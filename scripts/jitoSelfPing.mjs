// scripts/jitoSelfPing.mjs
import 'dotenv/config';
import { Connection, Transaction, TransactionInstruction, PublicKey, SystemProgram } from '@solana/web3.js';
import { submitBundleRpc } from '../bot/utils/engineClient.mjs';
import EngineMetrics from '../bot/utils/engineMetrics.mjs';
import { getKeypair } from '../bot/utils/wallet.mjs';

// Use your best RPC (Helius recommended)
const RPC = process.env.RPC_URL || process.env.HELIUS_RPC_URL || process.env.RPC_PRIMARY;
if (!RPC) throw new Error('Set RPC_URL in .env');

// --- Jito MAINNET tip payment accounts (public, from Jito docs) ---
const JITO_TIP_ACCOUNTS = [
  new PublicKey('96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5'),
  new PublicKey('HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe'),
  new PublicKey('Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY'),
  new PublicKey('ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49'),
  new PublicKey('DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh'),
  new PublicKey('ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt')
];
// ------------------------------------------------------------------

const TIP_LAMPORTS = Number(process.env.JITO_BUNDLE_TIP_LAMPORTS || 1_000_000); // 0.001 SOL
const RANDOMIZE_TIP = (process.env.JITO_BUNDLE_TIP_RANDOMIZE || 'true') === 'true';
const MEMO_PROGRAM = new PublicKey('Memo111111111111111111111111111111111111111');

function pickTipAccount() {
  if (!JITO_TIP_ACCOUNTS.length) throw new Error('No Jito tip accounts configured');
  return RANDOMIZE_TIP
    ? JITO_TIP_ACCOUNTS[Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length)]
    : JITO_TIP_ACCOUNTS[0];
}

async function buildSignedMemoWithTipTx(connection, kp, memoText = 'ping') {
  const tipPubkey = pickTipAccount();
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('finalized');

  const tipIx = SystemProgram.transfer({
    fromPubkey: kp.publicKey,
    toPubkey: tipPubkey,
    lamports: TIP_LAMPORTS
  });

  const memoIx = new TransactionInstruction({
    programId: MEMO_PROGRAM,
    keys: [],
    data: Buffer.from(memoText, 'utf8')
  });

  const tx = new Transaction({
    feePayer: kp.publicKey,
    blockhash,
    lastValidBlockHeight
  }).add(tipIx, memoIx);

  tx.sign(kp);
  const raw = tx.serialize();
  const b64 = Buffer.from(raw).toString('base64');
  return { b64, tipPubkey: tipPubkey.toBase58() };
}

async function main() {
  const attempts = Number(process.argv[2] || 5);
  const delayMs  = Number(process.argv[3] || 250);

  const connection = new Connection(RPC, { commitment: 'confirmed' });
  const kp = await getKeypair();
  const metrics = new EngineMetrics('jito-self-ping');

  for (let i = 1; i <= attempts; i++) {
    const t0 = Date.now();
    try {
      const { b64, tipPubkey } = await buildSignedMemoWithTipTx(connection, kp, `ping-${i}-${t0}`);
      const res = await submitBundleRpc([b64], { encoding: 'base64' });
      const t1 = Date.now();
      metrics.record({
        attempt: i, status: res.status ?? null, ok: Boolean(res.ok),
        startMs: t0, endMs: t1, body: res.body ?? null, error: res.error ?? null,
        extra: { tipPubkey, tipLamports: TIP_LAMPORTS }
      });
      console.log(`[jitoSelfPing] #${i}:`, res.ok ? 'ok' : 'fail', res.status, (res.body?.error?.message || ''));
    } catch (e) {
      const t1 = Date.now();
      metrics.record({
        attempt: i, status: e?.status ?? null, ok: false,
        startMs: t0, endMs: t1, body: null, error: e?.message ?? String(e),
        extra: { note: 'exception' }
      });
      console.error(`[jitoSelfPing] #${i} error:`, e?.message || e);
    }
    if (i < attempts) await new Promise(r => setTimeout(r, delayMs));
  }

  metrics.saveSummary();
  metrics.printSummary();
  console.log('[jitoSelfPing] logs:', metrics.logPath);
}

main().catch(e => { console.error(e); process.exit(1); });
