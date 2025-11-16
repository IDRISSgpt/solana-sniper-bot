// Minimal HTTP server for ngrok smoke testing (no dependencies)
import http from 'http';
import { URL } from 'url';

const PORT = process.env.PORT || 3005;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const raw = Buffer.concat(chunks).toString('utf8');
  let json = null; try { json = raw ? JSON.parse(raw) : null; } catch {}

  if (req.method === 'GET' && url.pathname === '/healthz') {
    res.writeHead(200, {'content-type':'text/plain'}); res.end('ok'); return;
  }
  if (req.method === 'POST' && url.pathname === '/echo') {
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({ ok:true, ts: Date.now(), received: json, headers: req.headers }));
    return;
  }
  if (req.method === 'POST' && url.pathname.startsWith('/tg/')) {
    console.log('[tg] incoming update:', json);
    res.writeHead(200, {'content-type':'text/plain'}); res.end('ok'); return;
  }
  res.writeHead(404, {'content-type':'text/plain'}); res.end('not found');
});

server.listen(PORT, () => console.log(`[smoke] listening on ${PORT}`));
