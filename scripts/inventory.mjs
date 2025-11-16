// scripts/inventory.mjs
// Build a simple import graph, find orphans, and emit a markdown report.
// Run: node scripts/inventory.mjs

import fs from 'fs';
import path from 'path';
import url from 'url';

const ROOT = process.cwd();
const DATA_DIR = path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const exts = new Set(['.mjs', '.js', '.ts']);
const ignoreDirs = new Set(['node_modules', '.git', 'dist', 'build', '.turbo', '.next', 'archive', 'out']);
const entryHints = [
  // known or likely entrypoints / daemons
  'bot/trading/handleMint.mjs',
  'bot/daemons/autoSellDaemon.mjs',
  'bot/utils/telegramBot.mjs',
  'scripts/ai-bridge.mjs',
  'scripts/copilot.mjs',
  'scripts/doctor.mjs',
  'scripts/progress.mjs',
];

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    if (name.isDirectory()) {
      if (ignoreDirs.has(name.name)) continue;
      walk(path.join(dir, name.name), out);
    } else {
      const ext = path.extname(name.name);
      if (exts.has(ext)) out.push(path.join(dir, name.name));
    }
  }
  return out;
}

function read(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch { return ''; }
}

function norm(p) {
  let rel = path.relative(ROOT, p).split(path.sep).join('/');
  if (!rel.startsWith('./') && !rel.startsWith('../')) rel = rel;
  return rel;
}

function resolveImport(fromFile, spec) {
  // Only resolve local imports
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const fromDir = path.dirname(fromFile);
  const base = path.resolve(fromDir, spec);
  const candidates = [
    base,
    base + '.mjs',
    base + '.js',
    base + '.ts',
    path.join(base, 'index.mjs'),
    path.join(base, 'index.js'),
    path.join(base, 'index.ts'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return norm(c);
  }
  return null;
}

// Crude import regexes (handles import/export and dynamic import())
const IMPORT_RES = [
  /import\s+(?:[^'"]+)\s+from\s+['"]([^'"]+)['"]/g,
  /import\s*['"]([^'"]+)['"]/g,
  /export\s+\*\s+from\s+['"]([^'"]+)['"]/g,
  /await\s+import\s*\(\s*['"]([^'"]+)['"]\s*\)/g
];

const files = walk(ROOT).map(norm);
const graph = {};      // file -> Set<imported file>
const revGraph = {};   // file -> Set<files that import me>
const external = {};   // file -> Set<external module specs>
for (const f of files) {
  graph[f] = new Set();
  revGraph[f] = new Set();
  external[f] = new Set();
}

for (const f of files) {
  const src = read(path.join(ROOT, f));
  const specs = new Set();
  for (const re of IMPORT_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src))) specs.add(m[1]);
  }
  for (const spec of specs) {
    const resolved = resolveImport(path.join(ROOT, f), spec);
    if (resolved) {
      graph[f].add(resolved);
    } else {
      // external or unresolved (treat as external)
      if (!spec.startsWith('./') && !spec.startsWith('../')) external[f].add(spec);
    }
  }
}

// Fill reverse edges
for (const [from, tos] of Object.entries(graph)) {
  for (const to of tos) revGraph[to].add(from);
}

// Identify roots: any file that is an entrypoint or not imported by anyone
const roots = new Set();
for (const f of files) {
  if (entryHints.includes(f)) { roots.add(f); continue; }
  if (revGraph[f].size === 0) {
    // Potential script/daemon entry; treat as root candidate
    roots.add(f);
  }
}

// Reachability from roots
const visited = new Set();
function dfs(f) {
  if (visited.has(f)) return;
  visited.add(f);
  for (const to of graph[f]) dfs(to);
}
for (const r of roots) dfs(r);

// Orphans = files never reached from any root
const orphans = files.filter(f => !visited.has(f));

// “Maybe” = reached but imported by only 0–1 files and not in minimal list
const minimalKeep = new Set([
  // list minimal must-keeps
  'bot/trading/handleMint.mjs',
  'bot/utils/autoBuyREST.mjs',
  'bot/trading/exitEngine.mjs',
  'bot/daemons/autoSellDaemon.mjs',
  'bot/listeners/wsLiqProbe.mjs',
  'bot/listeners/poolListener.mjs',
  'bot/utils/jupClient.mjs',
  'bot/utils/rpcRouter.mjs',
  'bot/utils/rateLimiters.mjs',
  'bot/utils/honeypotCheck.mjs',
  'bot/utils/wallet.mjs',
  'bot/utils/http.mjs',
  'bot/utils/botStatus.mjs',
  'bot/utils/pnlTracker.mjs',
  'bot/utils/holdings.mjs',
  'tools/positionsStore.mjs',
  'bot/utils/telegramBot.mjs',
  'scripts/doctor.mjs',
  'scripts/ai-bridge.mjs',
  'scripts/copilot.mjs',
  'scripts/progress.mjs',
]);

const maybe = files
  .filter(f => visited.has(f) && !minimalKeep.has(f))
  .filter(f => revGraph[f].size <= 1);

// Emit JSON
const outJson = {
  roots: Array.from(roots),
  files: files.map(f => ({
    file: f,
    imports: Array.from(graph[f]),
    importedBy: Array.from(revGraph[f]),
    external: Array.from(external[f]),
    isRoot: roots.has(f),
    reachable: visited.has(f),
    isOrphan: !visited.has(f),
  })),
  stats: {
    totalFiles: files.length,
    roots: roots.size,
    reachable: visited.size,
    orphans: orphans.length,
  }
};

fs.writeFileSync(path.join(DATA_DIR, 'repo-graph.json'), JSON.stringify(outJson, null, 2));

// Emit markdown report
function mdList(title, arr) {
  return arr.length ? `### ${title}\n` + arr.map(a => `- \`${a}\``).join('\n') + '\n\n' : '';
}
const coreReachable = Array.from(minimalKeep).filter(f => files.includes(f));
const report =
`# Repo Inventory Report

**Total files:** ${files.length}  
**Roots detected:** ${roots.size}  
**Reachable:** ${visited.size}  
**Orphans:** ${orphans.length}

${mdList('Core files present (minimal keep)', coreReachable)}
${mdList('Roots (entrypoints & scripts)', Array.from(roots).sort())}
${mdList('Maybe (low fan-in; used by ≤1 file; review)', maybe.sort())}
${mdList('Orphans (unreachable from any root; candidates to archive/)', orphans.sort())}

> Generated by \`scripts/inventory.mjs\` on ${new Date().toISOString()}.
`;

fs.writeFileSync(path.join(DATA_DIR, 'repo-report.md'), report);
fs.writeFileSync(path.join(DATA_DIR, 'repo-orphans.txt'), orphans.sort().join('\n') + '\n');

console.log('[inventory] Wrote:');
console.log('  - data/repo-graph.json');
console.log('  - data/repo-report.md');
console.log('  - data/repo-orphans.txt');
console.log('Tip: review orphans, then:');
console.log('  mkdir -p archive && xargs -a data/repo-orphans.txt -I{} sh -c \'mkdir -p "$(dirname "archive/{}")"; git mv "{}" "archive/{}"\'');
