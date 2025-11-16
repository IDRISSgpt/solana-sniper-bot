// scripts/attempts-digest.mjs
import fs from 'fs';

function readAttempts(path) {
  const raw = fs.readFileSync(path, 'utf8');
  // NDJSON?
  if (raw.includes('\n{') && !raw.trim().startsWith('[') && !raw.trim().startsWith('{')) {
    return raw.split('\n').map(l => l.trim()).filter(Boolean).map(l => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  }
  // JSON
  const js = JSON.parse(raw);
  if (Array.isArray(js)) return js;

  // Object → try common nests, else values
  for (const k of ['attempts','rows','list','items','data']) {
    if (Array.isArray(js[k])) return js[k];
  }
  const vals = Object.values(js);
  if (vals.every(v => typeof v === 'object' && !Array.isArray(v))) return vals;
  if (vals.some(v => Array.isArray(v))) return vals.flatMap(v => Array.isArray(v) ? v : []);
  return vals;
}

const rows = readAttempts('./data/attempts.json');
const last = rows.slice(-500);

const by = (key) => {
  const m = new Map();
  for (const r of last) m.set(r[key] || 'unknown', (m.get(r[key] || 'unknown') || 0) + 1);
  return [...m.entries()].sort((a,b)=>b[1]-a[1]);
};

console.log('== Attempts digest (last', last.length, ') ==');
console.log('\nBy stage:');
for (const [k,v] of by('stage')) console.log(String(v).padStart(5), k);

console.log('\nTop reasons:');
for (const [k,v] of by('reason').slice(0,25)) console.log(String(v).padStart(5), k);

console.log('\nRecent (20): ts mint stage reason');
for (const r of last.slice(-20)) {
  console.log(r.ts, r.mint, r.stage || '', r.reason || '');
}
