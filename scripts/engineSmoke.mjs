import 'dotenv/config';
import { submitBundle } from '../bot/utils/engineClient.mjs';

async function main() {
  // Empty array will fail server-side if endpoint requires real txs,
  // but we just want to confirm request path, headers, and rate limiting.
  // If their API requires at least one tx, you'll see a clean 4xx with message.
  const resp = await submitBundle([]);
  console.log('[engineSmoke] response:', resp);
}
main().catch(e => {
  console.error('[engineSmoke] error:', e?.message || e);
  process.exit(1);
});
