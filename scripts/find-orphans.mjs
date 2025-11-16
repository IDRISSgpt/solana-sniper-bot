// scripts/find-orphans.mjs
import { readFileSync, existsSync, readdirSync } from 'fs';
import path from 'path';

const exts = ['.mjs', '.js', '.cjs', '.json'];
const isRel = s => s.startsWith('./') || s.startsWith('../');

function resolveImport(fromFile, spec) {
  if (!isRel(spec)) return null; // external deps ignored
  let p = path.resolve(path.dirname(fromFile), spec);
  const tryPaths = [];
  if (existsSync(p) && exts.includes(path.extname(p))) return path.normalize(p);
  if (!path.extname(p)) tryPaths.push(p, ...exts.map(e => p + e), ...exts.map(e => path.join(p, 'index' + e)));
  else tryPaths.push(p);
  for (const cand of tryPaths) if (existsSync(cand)) return path.normalize(cand);
  return null;
}

function parseImports(file) {
  const src = readFileSync(file, 'utf8');
  const re = /import\s+(?:.+?\sfrom\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;
  const out = [];
  let m;
  while ((m = re.exec(src))) {
    const spec = m[1] || m[2] || m[3];
    const r = resolveImport(file, spec);
    if (r) out.push(r);
  }
  return out;
}

function collectAllFiles(dir) {
  const skip = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.vscode', '.idea']);
  const out = [];
  (function walk(d) {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      if (skip.has(ent.name)) continue;
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (exts.includes(path.extname(p))) out.push(path.normalize(p));
    }
  })(dir);
  return out;
}

// ---- CLI ----
const entries = process.argv.slice(2).map(p => path.resolve(p));
if (!entries.length) {
  console.error('Usage: node scripts/find-orphans.mjs <entry1> <entry2> ...');
  process.exit(1);
}
const root = process.cwd();
const all = new Set(collectAllFiles(path.join(root, 'bot')));
const visited = new Set();

const queue = [];
for (const e of entries) {
  if (existsSync(e)) { visited.add(e); queue.push(e); }
  else console.error('WARN: entry not found:', e);
}

while (queue.length) {
  const f = queue.shift();
  for (const k of parseImports(f)) {
    if (all.has(k) && !visited.has(k)) { visited.add(k); queue.push(k); }
  }
}

const orphans = [...all].filter(f => !visited.has(f));
console.log('Visited:', visited.size, ' Total:', all.size);
console.log('Orphans (unreachable from entries):');
for (const f of orphans) console.log(' -', path.relative(root, f));
