// no-op 429/debug patcher (prevents "[debug-429] ..." logs)

export function patchFetch() { /* no-op */ }
export function patchHTTP() { /* no-op */ }
export function patchHTTPS() { /* no-op */ }
export function install() { /* no-op */ }

/**
 * report429Host(host)
 * - expected by jupiterV6.mjs to record rate-limit events.
 * - we provide a harmless stub so imports never fail.
 */
export function report429Host(host) {
  if (process?.env?.DEBUG_429 === 'true') {
    console.warn(`[debug-429] 429 from host: ${host}`);
  }
  return host;
}

export default {
  patchFetch,
  patchHTTP,
  patchHTTPS,
  install,
  report429Host,
};
