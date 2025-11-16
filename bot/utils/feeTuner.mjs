// File: bot/utils/feeTuner.mjs
// Purpose: lightweight fee tuning stub for sellFull & autosell scripts

export function getOptimalFeeBps() {
  // baseline fee (0.5%)
  return 50;
}

export function adjustFeeBasedOnLatency(latencyMs) {
  // adapt fees based on latency (for Jito or priority fee tuning)
  if (latencyMs > 2000) return 80;  // bump if laggy
  if (latencyMs < 500) return 30;   // tighten if fast
  return 50;
}

export default { getOptimalFeeBps, adjustFeeBasedOnLatency };
