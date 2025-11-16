// getWalletAddress.mjs
import { Keypair } from '@solana/web3.js';
import fs from 'fs';
import path from 'path';

const FILE =
  process.env.KEYPAIR_PATH ||
  process.env.WALLET_PATH ||
  './wallet/keypair.json';

function parseKeypair(jsonRaw) {
  let data;
  try {
    data = JSON.parse(jsonRaw);
  } catch (e) {
    throw new Error(`File is not valid JSON: ${e.message}`);
  }

  // 1) Solana CLI array: [64 numbers]
  if (Array.isArray(data)) {
    return Keypair.fromSecretKey(Uint8Array.from(data));
  }

  // 2) { secretKey: [...] } or { secretKey: "base58" }
  if (data && data.secretKey != null) {
    if (Array.isArray(data.secretKey)) {
      return Keypair.fromSecretKey(Uint8Array.from(data.secretKey));
    }
    if (typeof data.secretKey === 'string') {
      // Minimal base58 decoder (no external deps)
      const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
      const MAP = new Map(ALPHABET.split('').map((c, i) => [c, i]));
      const toBytes = (b58) => {
        const bytes = [0];
        for (const ch of b58) {
          const val = MAP.get(ch);
          if (val == null) throw new Error('Invalid base58 character');
          let carry = val;
          for (let i = 0; i < bytes.length; ++i) {
            const x = bytes[i] * 58 + carry;
            bytes[i] = x & 0xff;
            carry = x >> 8;
          }
          while (carry) {
            bytes.push(carry & 0xff);
            carry >>= 8;
          }
        }
        for (const ch of b58) { if (ch === '1') bytes.push(0); else break; }
        return Uint8Array.from(bytes.reverse());
      };
      return Keypair.fromSecretKey(toBytes(data.secretKey));
    }
  }

  throw new Error('Unrecognized keypair format. Expect an array or { secretKey }.');
}

try {
  const p = path.resolve(FILE);
  if (!fs.existsSync(p)) throw new Error(`Keypair file not found: ${p}`);

  const raw = fs.readFileSync(p, 'utf8');
  const kp = parseKeypair(raw);

  console.log('Your wallet address is:', kp.publicKey.toBase58());
} catch (err) {
  console.error('Failed to load keypair:', err.message);
  process.exit(1);
}
