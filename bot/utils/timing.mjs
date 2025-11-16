/**
 * Minimal timing helpers shim for jupiterV6/doctor dry-run tests.
 * Lightweight ESM module — non-invasive.
 */

export const now = () => Date.now();

export const sleep = (ms) => new Promise((res) => setTimeout(res, Number(ms) || 0));

export function ms(n, d = 0) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.max(0, Math.round(v)) : d;
}

/**
 * measureAsync(fn, ...args) -> { result, elapsed }
 * Accepts an async or sync function; returns a Promise that resolves to an object.
 */
export async function measureAsync(fn, ...args) {
  const t0 = Date.now();
  const res = await Promise.resolve().then(() => fn(...args));
  return { result: res, elapsed: Date.now() - t0 };
}

/**
 * timeit(fn, timeoutMs) -> { result, elapsed } or throws on timeout
 * If caller needs timeout semantics, they can implement on top of this.
 */
export async function timeit(fn, timeoutMs = 0) {
  if (!timeoutMs) return measureAsync(fn);
  let timer;
  try {
    const p = (async () => await Promise.resolve().then(() => fn()))();
    const t = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('TIMEOUT')), timeoutMs); });
    const res = await Promise.race([p, t]);
    return { result: res, elapsed: Date.now() - (Date.now() - (timer ? 0 : 0)) };
  } finally { clearTimeout(timer); }
}

export default { now, sleep, ms, measureAsync, timeit };
