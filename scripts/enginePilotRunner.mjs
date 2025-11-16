// scripts/enginePilotRunner.mjs
import 'dotenv/config';
import { submitBundleRpc } from '../bot/utils/engineClient.mjs';
import EngineMetrics from '../bot/utils/engineMetrics.mjs';

function parseArg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx === -1) return fallback;
  return process.argv[idx+1] ?? fallback;
}

const ATTEMPTS = Number(parseArg('attempts', 20));
const DELAY_MS = Number(parseArg('delay', 1000)); // spacing between attempts
const NAME = parseArg('name', 'engine-pilot');

const metrics = new EngineMetrics(NAME);

async function runOne(i) {
  const start = Date.now();
  let res;
  try {
    res = await submitBundleRpc([]); // empty transactions array for connectivity
  } catch (err) {
    const end = Date.now();
    metrics.record({
      attempt: i,
      status: err?.status ?? null,
      ok: false,
      startMs: start,
      endMs: end,
      body: null,
      error: err?.message ?? String(err),
      extra: { note: 'exception' }
    });
    return;
  }
  const end = Date.now();
  // res shape: { ok: true|false, attempt, status, body, error }
  metrics.record({
    attempt: i,
    status: res.status ?? (res?.body && res.body?.error && res.body?.error?.code) ? res.body.error.code : null,
    ok: Boolean(res.ok),
    startMs: start,
    endMs: end,
    body: res.body ?? null,
    error: res.error ?? null,
    extra: { raw: res }
  });
}

async function main() {
  console.log(`[enginePilotRunner] starting ${ATTEMPTS} attempts (delay ${DELAY_MS}ms)`);
  for (let i=1;i<=ATTEMPTS;i++) {
    await runOne(i);
    if (i < ATTEMPTS) await new Promise(r => setTimeout(r, DELAY_MS));
  }
  const summary = metrics.getSummary();
  metrics.saveSummary();
  metrics.printSummary();
  console.log('[enginePilotRunner] detailed logs at:', summary.logPath);
  console.log('[enginePilotRunner] summary file:', summary.logPath.replace(/\\.jsonl$/, '.summary.json'));
  process.exit(0);
}

main().catch(e => {
  console.error('[enginePilotRunner] fatal', e?.message || e);
  process.exit(1);
});
