import 'dotenv/config';
import { submitBundleRpc } from '../bot/utils/engineClient.mjs';

async function main() {
  // start with an empty transactions array to test reachability
  const resp = await submitBundleRpc([]);
  console.log('engineSmokeRpc result:', resp);
}
main().catch(e => { console.error(e); process.exit(1); });
