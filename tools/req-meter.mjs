// File: tools/req-meter.mjs
// no-op request meter (silences "[meter] ..." and avoids file writes)
//
// This module intentionally does nothing. It's a compatibility shim so that
// any previous imports (wrapFetch/start/startMeter) still resolve without
// introducing CPU/disk overhead.

export function wrapFetch(fn) { return fn; }
export function start() { /* no-op */ }
export function startMeter() { /* no-op */ }

// Optional helpers some callers might expect:
export const enabled = false;
export function setEnabled(_) { /* no-op */ }

export default { wrapFetch, start, startMeter, enabled, setEnabled };
