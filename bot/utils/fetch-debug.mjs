// File: bot/utils/fetch-debug.mjs
// Lightweight, opt-in fetch debug shim.
// • No overhead unless FETCH_DEBUG=1 (or true/on/yes)
// • Sampling via FETCH_DEBUG_SAMPLE=0..1 (default 1)
// • Slow-call alert via FETCH_DEBUG_SLOW_MS (default 1200)
// • Endpoint filter via FETCH_DEBUG_MATCH (regex string)
// • Safe redaction of tokens & long bodies
//
// Exports:
//   wrapFetch(fn)       -> fn (no-op when disabled) or a timed/logging wrapper
//   maybeRedactBody(x)  -> safe body preview for logs
//   startMeter()        -> monkey-patch globalThis.fetch with wrapper (opt-in)
//   default             -> { wrapFetch, maybeRedactBody, startMeter }

const truthy = v => ['1','true','on','yes'].includes(String(v ?? '').toLowerCase());
const DEBUG_ENABLED     = truthy(process.env.FETCH_DEBUG);
const SAMPLE_RATE       = Math.max(0, Math.min(1, Number(process.env.FETCH_DEBUG_SAMPLE ?? 1)));
const SLOW_MS           = Math.max(0, Number(process.env.FETCH_DEBUG_SLOW_MS ?? 1200));
const MATCH_SRC         = String(process.env.FETCH_DEBUG_MATCH ?? '(?:/swap/v1/(?:quote|swap)|jup\\b|jupiter)');

// Precompiled filter regex; broad enough to catch Jupiter & DEX calls by default.
let MATCH_RE;
try { MATCH_RE = new RegExp(MATCH_SRC, 'i'); } catch { MATCH_RE = /./; }

// Cheap sampler
function hitSample() {
  if (SAMPLE_RATE >= 1) return true;
  if (SAMPLE_RATE <= 0) return false;
  return Math.random() < SAMPLE_RATE;
}

// Safe header/body redaction for logs
export function maybeRedactBody(x) {
  try {
    if (x == null) return null;
    if (typeof x === 'string') {
      const s = x.trim();
      if (!s) return '';
      // Trim huge payloads
      const slim = s.length > 2048 ? s.slice(0, 2048) + '…(trunc)' : s;
      // Basic JSON elision of keys that often hold creds
      try {
        const j = JSON.parse(slim);
        const redactKeys = ['authorization', 'apiKey', 'apikey', 'token', 'jwt', 'secret'];
        const walk = (o, depth = 0) => {
          if (!o || typeof o !== 'object' || depth > 4) return o;
          if (Array.isArray(o)) return o.map(v => walk(v, depth + 1));
          const out = {};
          for (const [k, v] of Object.entries(o)) {
            if (redactKeys.includes(k.toLowerCase())) out[k] = '***';
            else if (typeof v === 'string' && v.length > 256) out[k] = v.slice(0, 256) + '…';
            else out[k] = walk(v, depth + 1);
          }
          return out;
        };
        return JSON.stringify(walk(j));
      } catch {
        // Mask Bearer tokens inline
        return slim.replace(/(Bearer\s+)[A-Za-z0-9._-]{10,}/gi, '$1***');
      }
    }
    if (x && typeof x === 'object') {
      // Don’t iterate streams/blobs; give a type hint instead.
      if (x instanceof ArrayBuffer || ArrayBuffer.isView(x)) return `<buffer ${x.byteLength ?? x.length} bytes>`;
      if (typeof x.text === 'function' || typeof x.arrayBuffer === 'function') return `<body:stream>`;
      // Shallow clone with redaction for known keys
      const redactKeys = ['authorization', 'apiKey', 'apikey', 'token', 'jwt', 'secret'];
      const out = {};
      for (const [k, v] of Object.entries(x)) {
        if (redactKeys.includes(String(k).toLowerCase())) out[k] = '***';
        else if (typeof v === 'string' && v.length > 256) out[k] = v.slice(0, 256) + '…';
        else out[k] = v;
      }
      return out;
    }
    return String(x);
  } catch {
    return '<unserializable>';
  }
}

function redactHeaders(h) {
  try {
    if (!h) return null;
    const obj = {};
    // Works for Headers or plain objects
    const iter = (typeof h.forEach === 'function')
      ? cb => h.forEach((v, k) => cb(k, v))
      : cb => Object.entries(h).forEach(([k, v]) => cb(k, v));
    iter((k, v) => {
      const kl = String(k).toLowerCase();
      if (kl === 'authorization' || kl === 'x-api-key' || kl === 'api-key' || kl === 'proxy-authorization') {
        obj[k] = '***';
      } else {
        obj[k] = Array.isArray(v) ? v.map(s => String(s)) : String(v);
      }
    });
    return obj;
  } catch { return null; }
}

function shouldLog(url) {
  if (!DEBUG_ENABLED) return false;
  try {
    const u = String(url || '');
    if (!MATCH_RE.test(u)) return false;
    return hitSample();
  } catch { return false; }
}

// Main wrapper
export function wrapFetch(fn) {
  if (!DEBUG_ENABLED || typeof fn !== 'function') return fn;
  return async function wrappedFetch(input, init = {}) {
    const t0 = performance.now ? performance.now() : Date.now();
    const url = typeof input === 'string' ? input : (input?.url ?? '');
    const logThis = shouldLog(url);
    let res, err;
    try {
      res = await fn(input, init);
      return res;
    } catch (e) {
      err = e;
      throw e;
    } finally {
      const t1 = performance.now ? performance.now() : Date.now();
      const dt = Math.max(0, t1 - t0);
      if (!logThis && !(SLOW_MS && dt >= SLOW_MS)) return;

      try {
        const method = (init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
        const status = res?.status ?? (err ? 'ERR' : '—');
        const headers = redactHeaders(init?.headers || (typeof input === 'object' && input?.headers));
        const body = maybeRedactBody(init?.body);

        const tag = dt >= SLOW_MS ? '[fetch-slow]' : '[fetch]';
        const line = `${tag} ${method} ${status} ${Math.round(dt)}ms ${url}`;
        // Keep console minimal to avoid CPU/IO spikes
        // eslint-disable-next-line no-console
        console.log(line);
        if (logThis) {
          // eslint-disable-next-line no-console
          console.log('  reqHeaders=', headers);
          if (body != null) {
            // eslint-disable-next-line no-console
            console.log('  reqBody=', body);
          }
          if (res && res.headers) {
            const rh = {};
            try { res.headers.forEach((v, k) => { rh[k] = String(v); }); } catch {}
            // eslint-disable-next-line no-console
            console.log('  resHeaders=', rh);
          }
          if (err) {
            // eslint-disable-next-line no-console
            console.log('  error=', String(err?.message || err));
          }
        }
      } catch {
        /* swallow logging failures */
      }
    }
  };
}

// Global meter: opt-in monkey-patch of globalThis.fetch
export function startMeter() {
  if (!DEBUG_ENABLED) return;
  try {
    const g = globalThis;
    if (!g || !g.fetch || g.__fetchDebugWrapped) return;
    g.fetch = wrapFetch(g.fetch.bind(g));
    g.__fetchDebugWrapped = true;
  } catch {
    /* ignore */
  }
}

// Some callers might import a default; keep it harmless.
export default { wrapFetch, maybeRedactBody, startMeter };
