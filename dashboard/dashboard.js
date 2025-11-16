// ---------- Small helpers ----------
const fmt4 = (n) => (Number.isFinite(n) ? n.toFixed(4) : '0.0000');
const pct2 = (n) => (Number.isFinite(n) ? n.toFixed(2) : '0.00');

function formatHeldTime(buyTimestamp) {
  if (!buyTimestamp) return '–';
  const ts = typeof buyTimestamp === 'string' ? Date.parse(buyTimestamp) : Number(buyTimestamp);
  if (!Number.isFinite(ts)) return '–';
  let diff = Math.max(0, Date.now() - ts);
  const d = Math.floor(diff / 86400000); diff %= 86400000;
  const h = Math.floor(diff / 3600000);  diff %= 3600000;
  const m = Math.floor(diff / 60000);    diff %= 60000;
  const s = Math.floor(diff / 1000);
  if (d) return d + 'd ' + h + 'h';
  if (h) return h + 'h ' + m + 'm';
  return m + 'm ' + s + 's';
}

function getProfitColor(pct) {
  if (pct > 30) return 'bg-green-800';
  if (pct < -30) return 'bg-red-800';
  return 'bg-gray-800';
}

function solscanMintUrl(mint) {
  return 'https://solscan.io/token/' + encodeURIComponent(mint);
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;')
                  .replace(/</g, '&lt;')
                  .replace(/>/g, '&gt;');
}
function escapeAttr(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&#39;');
}

function ensureToast() {
  var t = document.getElementById('toast');
  if (t) return t;
  t = document.createElement('div');
  t.id = 'toast';
  var st = t.style;
  st.position = 'fixed'; st.bottom = '16px'; st.left = '50%'; st.transform = 'translateX(-50%)';
  st.padding = '10px 14px'; st.borderRadius = '8px'; st.background = 'rgba(20,20,20,0.9)';
  st.color = '#fff'; st.fontSize = '14px'; st.boxShadow = '0 4px 14px rgba(0,0,0,0.3)';
  st.opacity = '0'; st.transition = 'opacity .18s ease'; st.zIndex = 2147483647;
  document.body.appendChild(t);
  return t;
}
var toastTimeout = null;
function showToast(msg) {
  var t = ensureToast();
  t.textContent = msg;
  t.style.opacity = '1';
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(function(){ t.style.opacity = '0'; }, 1400);
}

// ---------- Fetch helpers (timeout + fallbacks) ----------
function fetchWithTimeout(url, opts, timeoutMs) {
  opts = opts || {};
  var controller = new AbortController();
  var userSignal = opts.signal;
  function onAbort(){ try { controller.abort(); } catch(e) {} }

  if (userSignal) {
    if (userSignal.aborted) controller.abort();
    else if (typeof userSignal.addEventListener === 'function') {
      userSignal.addEventListener('abort', onAbort, { once: true });
    }
  }
  var timer = setTimeout(function(){ try { controller.abort(); } catch(e) {} }, Math.max(1000, timeoutMs || 9000));

  // default dashboard header for API calls
  var headers = new Headers(opts.headers || {});
  if (!headers.has('X-Requested-With')) headers.set('X-Requested-With', 'dashboard');

  var finalOpts = {};
  for (var k in opts) if (Object.prototype.hasOwnProperty.call(opts, k)) finalOpts[k] = opts[k];
  finalOpts.signal = controller.signal;
  finalOpts.headers = headers;

  return fetch(url, finalOpts).finally(function(){
    clearTimeout(timer);
    if (userSignal && typeof userSignal.removeEventListener === 'function') {
      try { userSignal.removeEventListener('abort', onAbort); } catch(e) {}
    }
  });
}

async function parseJsonSafe(res) {
  // Handle 204 or empty body gracefully
  const text = await res.text();
  if (!text) return {};
  try { return JSON.parse(text); } catch { return {}; }
}

async function fetchJsonAny(paths, fetchOpts, timeoutMs) {
  var lastErr = null;
  for (var i=0;i<paths.length;i++) {
    var p = paths[i];
    try {
      var res = await fetchWithTimeout(p, Object.assign({ cache: 'no-store' }, fetchOpts || {}), timeoutMs || 9000);
      if (!res.ok) { lastErr = new Error('HTTP ' + res.status + ' @ ' + p); continue; }
      return await parseJsonSafe(res);
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('No endpoints reachable');
}

async function fetchTextAny(paths, fetchOpts, timeoutMs) {
  var lastErr = null;
  for (var i=0;i<paths.length;i++) {
    var p = paths[i];
    try {
      var res = await fetchWithTimeout(p, Object.assign({ cache: 'no-store' }, fetchOpts || {}), timeoutMs || 7000);
      if (!res.ok) { lastErr = new Error('HTTP ' + res.status + ' @ ' + p); continue; }
      return await res.text();
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('No endpoints reachable');
}

// ---------- Status badge ----------
function setStatusBadge(state, detail) {
  var el = document.getElementById('botStatus');
  if (!el) return;

  var states = {
    active: { text: 'Active', cls: 'bg-green-700' },
    paused: { text: 'Paused', cls: 'bg-yellow-700' },
    idle:   { text: 'Idle',   cls: 'bg-gray-700' },
    unknown:{ text: 'Unknown',cls: 'bg-gray-700' }
  };
  var s = states[state] || states.unknown;

  // remove only bg-*-700 we add
  el.className = (el.className || '')
    .split(/\s+/)
    .filter(function(c){ return !/^bg-(red|green|yellow|gray)-700$/.test(c); })
    .join(' ')
    .trim();

  el.classList.add('px-2','py-1','rounded','text-xs', s.cls);
  el.textContent = detail ? (s.text + ' • ' + detail) : s.text;
}

async function fetchStatus() {
  var FRESH_MS = 2 * 60 * 1000;
  try {
    var j = await fetchJsonAny(['/api/status', '/status']);
    var paused = !!(j.paused != null ? j.paused : (j.status === 'paused'));
    var running = !!(j.running != null ? j.running : (j.status === 'running'));
    var last = Number(j.lastHeartbeat != null ? j.lastHeartbeat : (j.lastMintTs != null ? j.lastMintTs : (j.heartbeat != null ? j.heartbeat : 0)));
    var fresh = Number.isFinite(last) && (Date.now() - last) <= FRESH_MS;

    if (paused) return setStatusBadge('paused');
    if (running || fresh) return setStatusBadge('active');
    return setStatusBadge('idle');
  } catch (e) {
    // fallback: heartbeat.txt or heartbeat.json
    try {
      var txt = await fetchTextAny(['/data/heartbeat.txt', '/heartbeat.txt']);
      var ts = Number((txt || '').trim());
      var fresh2 = Number.isFinite(ts) && (Date.now() - ts) <= FRESH_MS;
      return setStatusBadge(fresh2 ? 'active' : 'idle');
    } catch (e2) {
      try {
        var hj = await fetchJsonAny(['/data/heartbeat.json', '/heartbeat.json']);
        var t = Number(hj.t || (hj.ts ? Date.parse(hj.ts) : 0));
        var fresh3 = Number.isFinite(t) && (Date.now() - t) <= FRESH_MS;
        return setStatusBadge(fresh3 ? 'active' : 'idle');
      } catch (e3) {}
    }
  }
  setStatusBadge('unknown');
}

// ---------- PnL ----------
var pnlAbort = null;
async function fetchPnL() {
  try {
    if (pnlAbort) pnlAbort.abort();
    pnlAbort = new AbortController();

    var data = await fetchJsonAny(
      ['/api/pnl', '/pnl', '/api/pnl-summary'],
      { signal: pnlAbort.signal }
    );

    var realizedNet =
      Number.isFinite(data.realizedNet) ? data.realizedNet :
      Number.isFinite(data.realizedNetSol) ? data.realizedNetSol :
      Number.isFinite(data.realized) ? data.realized :
      Number.isFinite(data.totalProfit) ? data.totalProfit : 0;

    var buys =
      Number.isFinite(data.buys) ? data.buys :
      Number.isFinite(data.totalBuys) ? data.totalBuys :
      Number.isFinite(data.stats && data.stats.buys) ? data.stats.buys : 0;

    var sells =
      Number.isFinite(data.sells) ? data.sells :
      Number.isFinite(data.totalSells) ? data.totalSells :
      Number.isFinite(data.stats && data.stats.sells) ? data.stats.sells : 0;

    var pnlElement = document.getElementById('pnlSummary');
    if (pnlElement) pnlElement.textContent = fmt4(realizedNet) + ' SOL (' + buys + ' buys, ' + sells + ' sells)';
  } catch (err) {
    console.error('[dashboard] Failed to load PnL:', err);
    var el = document.getElementById('pnlSummary');
    if (el) el.textContent = 'Error loading';
    throw err;
  } finally {
    pnlAbort = null;
  }
}

// ---------- Holdings ----------
var holdingsAbort = null;
var lastRenderedJson = '';

function normalizeHoldingRow(token) {
  var mint = String(token.mint != null ? token.mint : (token.tokenMint != null ? token.tokenMint : (token.address != null ? token.address : '')));
  var symbol = token.symbol != null ? token.symbol : (token.ticker != null ? token.ticker : '');
  var buyAmount = Number(token.buyAmount != null ? token.buyAmount : (token.buySol != null ? token.buySol : (token.inSol != null ? token.inSol : 0)));
  var currentValue = Number(token.estSolValue != null ? token.estSolValue : (token.currentValue != null ? token.currentValue : (token.nowSol != null ? token.nowSol : 0)));
  var buyTs = token.buyTimestamp != null ? token.buyTimestamp : (token.purchasedAt != null ? token.purchasedAt : (token.ts != null ? token.ts : null));
  return { mint: mint, symbol: symbol, buyAmount: buyAmount, currentValue: currentValue, buyTimestamp: buyTs };
}

async function fetchHoldings() {
  try {
    if (holdingsAbort) holdingsAbort.abort();
    holdingsAbort = new AbortController();

    var data = await fetchJsonAny(
      ['/api/holdings', '/holdings', '/api/positions'],
      { signal: holdingsAbort.signal }
    );

    var list = Array.isArray(data) ? data : (Array.isArray(data && data.items) ? data.items : []);
    var normalized = list.map(normalizeHoldingRow);

    var table = document.getElementById('holdingsTable');
    if (!table) return;

    if (!normalized.length) {
      table.innerHTML = '<tr><td colspan="7" class="text-center py-4 text-gray-400">No holdings found.</td></tr>';
      lastRenderedJson = '[]';
      return;
    }

    normalized.sort(function(a, b) {
      var aPct = a.buyAmount > 0 ? ((a.currentValue - a.buyAmount) / a.buyAmount) : -Infinity;
      var bPct = b.buyAmount > 0 ? ((b.currentValue - b.buyAmount) / b.buyAmount) : -Infinity;
      return bPct - aPct;
    });

    var snapshot = JSON.stringify(normalized);
    if (snapshot === lastRenderedJson) return;
    lastRenderedJson = snapshot;

    var frag = document.createDocumentFragment();
    for (var i=0;i<normalized.length;i++) {
      var row = normalized[i];
      var mint = row.mint, symbol = row.symbol, buyAmount = row.buyAmount, currentValue = row.currentValue, buyTimestamp = row.buyTimestamp;
      var pnl = currentValue - buyAmount;
      var profitPct = buyAmount > 0 ? (pnl / buyAmount) * 100 : 0;
      var heldTime = buyTimestamp ? formatHeldTime(buyTimestamp) : '–';
      var profitClass = getProfitColor(profitPct);
      var displayName = symbol || mint;

      var logoUrl = 'https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/' + encodeURIComponent(mint) + '/logo.png';

      var tr = document.createElement('tr');
      tr.className = profitClass;
      tr.innerHTML =
        '<td class="px-4 py-2 border-b border-gray-700">' +
          '<div class="flex items-center gap-2">' +
            '<img src="'+logoUrl+'" alt="logo" class="w-5 h-5 rounded-full" onerror="this.style.display=\'none\'"/>' +
            '<span class="font-medium">'+escapeHtml(displayName)+'</span>' +
          '</div>' +
          '<div class="text-xs text-gray-300 mt-1 flex gap-3">' +
            '<button class="copy-mint underline decoration-dotted" data-mint="'+escapeAttr(mint)+'" title="Copy mint">Copy</button>' +
            '<a class="underline decoration-dotted" href="'+solscanMintUrl(mint)+'" target="_blank" rel="noopener">Solscan</a>' +
          '</div>' +
        '</td>' +
        '<td class="px-4 py-2 border-b border-gray-700">'+fmt4(buyAmount)+'</td>' +
        '<td class="px-4 py-2 border-b border-gray-700">'+fmt4(currentValue)+'</td>' +
        '<td class="px-4 py-2 border-b border-gray-700">'+fmt4(pnl)+' ('+pct2(profitPct)+'%)</td>' +
        '<td class="px-4 py-2 border-b border-gray-700">'+heldTime+'</td>' +
        '<td class="px-4 py-2 border-b border-gray-700">' +
          '<button class="sell-btn bg-red-600 hover:bg-red-700 text-white px-3 py-1 rounded" data-mint="'+escapeAttr(mint)+'" title="Click=100%, Alt=50%, Shift=25%">Sell</button>' +
        '</td>';
      frag.appendChild(tr);
    }
    table.innerHTML = '';
    table.appendChild(frag);
  } catch (err) {
    console.error('[dashboard] Failed to load holdings:', err);
    var table2 = document.getElementById('holdingsTable');
    if (table2) {
      table2.innerHTML = '<tr><td colspan="7" class="text-center py-4 text-red-400">Error loading holdings</td></tr>';
    }
    throw err;
  } finally {
    holdingsAbort = null;
  }
}

// ---------- Sell trigger (supports fraction) ----------
async function triggerSell(mint, fraction) {
  var frac = Math.max(0.01, Math.min(1.0, Number(fraction || 1.0)));
  var qs = '?fraction=' + encodeURIComponent(frac);
  var paths = [
    '/api/sell/' + encodeURIComponent(mint) + qs,
    '/sell/' + encodeURIComponent(mint) + qs,
    '/api/sell'
  ];
  var lastErr = null;
  for (var i=0;i<paths.length;i++) {
    var p = paths[i];
    try {
      var isJsonEndpoint = (p === '/api/sell');
      var res = await fetchWithTimeout(p, {
        method: 'POST',
        headers: isJsonEndpoint ? { 'Content-Type': 'application/json', 'X-Requested-With': 'dashboard' } : { 'X-Requested-With': 'dashboard' },
        body: isJsonEndpoint ? JSON.stringify({ mint: mint, fraction: frac }) : undefined
      }, 12000);
      var body = {};
      try { body = await res.json(); } catch(e){}
      if (!res.ok) throw new Error(body && body.error ? body.error : ('HTTP ' + res.status));
      return body;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('Sell endpoints unreachable');
}

// ---------- Event delegation ----------
document.addEventListener('click', async function(ev) {
  var sellBtn = ev.target.closest && ev.target.closest('.sell-btn');
  if (sellBtn) {
    var mint = sellBtn.dataset.mint;
    if (!mint) return;

    var fraction = ev.shiftKey ? 0.25 : (ev.altKey ? 0.50 : 1.0);
    if (!window.confirm('Sell ' + Math.round(fraction*100) + '% of ' + mint + '?')) return;

    var prev = sellBtn.textContent;
    sellBtn.disabled = true;
    sellBtn.textContent = 'Selling…';
    try {
      var result = await triggerSell(mint, fraction);
      showToast((result && result.message) || 'Sell triggered');
      await fetchHoldings();
      await fetchPnL();
    } catch (err) {
      console.error('[dashboard] Sell error:', err);
      showToast('Error triggering sell');
    } finally {
      sellBtn.disabled = false;
      sellBtn.textContent = prev;
    }
    return;
  }

  var copyBtn = ev.target.closest && ev.target.closest('.copy-mint');
  if (copyBtn) {
    var mint2 = copyBtn.dataset.mint;
    if (!mint2) return;
    try {
      await navigator.clipboard.writeText(mint2);
      showToast('Mint copied');
    } catch (e) {
      showToast('Copy failed');
    }
  }
});

// ---------- CSV + PnL viewer ----------
var dl = document.getElementById('downloadCsv');
if (dl) {
  dl.addEventListener('click', async function() {
    var targets = ['/api/pnl?format=csv', '/pnl.csv', '/api/pnl.csv'];
    for (var i=0;i<targets.length;i++) {
      var t = targets[i];
      try {
        var res = await fetchWithTimeout(t, { method: 'HEAD' }, 6000);
        if (res.ok) { window.location.href = t; return; }
      } catch (e) {}
    }
    showToast('CSV not available');
  });
}

var viewBtn = document.getElementById('viewPnl');
if (viewBtn) {
  viewBtn.addEventListener('click', function(e) {
    e.preventDefault();
    window.location.href = '/pnl.html';
  });
}

// ---------- Auto-refresh (error backoff + visibility throttle) ----------
var BASE_REFRESH_MS = 15000;
var HIDDEN_REFRESH_MS = 60000;
var MAX_BACKOFF_MS = 60000;
var consecutiveFailures = 0;
var nextTimer = null;

async function runRefreshCycle() {
  try {
    await Promise.all([
      fetchStatus(),
      fetchHoldings(),
      fetchPnL()
    ]);
    consecutiveFailures = 0;
  } catch (e) {
    consecutiveFailures = Math.min(10, consecutiveFailures + 1);
  } finally {
    scheduleNext();
  }
}

function scheduleNext() {
  if (nextTimer) clearTimeout(nextTimer);
  var hidden = document.hidden;
  var backoff = Math.min(MAX_BACKOFF_MS, BASE_REFRESH_MS * Math.pow(2, consecutiveFailures));
  var delay = hidden ? Math.max(HIDDEN_REFRESH_MS, backoff) : backoff;
  nextTimer = setTimeout(runRefreshCycle, delay);
}

document.addEventListener('visibilitychange', function() {
  scheduleNext();
});

// ---------- Initial load ----------
runRefreshCycle();

// Expose manual refresh for debugging
window.refreshDashboard = function() { consecutiveFailures = 0; runRefreshCycle(); };

