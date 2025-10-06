// scripts/log-imports-loader.mjs
// ESM loader that logs local module loads to data/used-modules.jsonl + .txt
import fs from 'fs';
import path from 'path';
import { pathToFileURL, fileURLToPath } from 'url';

const ROOT = process.cwd();
const DATA_DIR = path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const JSONL = path.join(DATA_DIR, 'used-modules.jsonl');
const TXT   = path.join(DATA_DIR, 'used-modules.txt');

const SEEN = new Set();
function record(filePath) {
  const rel = path.relative(ROOT, filePath).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || rel.includes('node_modules')) return;
  if (SEEN.has(rel)) return;
  SEEN.add(rel);
  try { fs.appendFileSync(JSONL, JSON.stringify({ ts: new Date().toISOString(), file: rel }) + '\n'); } catch {}
  try { fs.appendFileSync(TXT, rel + '\n'); } catch {}
}

// Node asks us how to resolve an import
export async function resolve(specifier, context, defaultResolve) {
  const res = await defaultResolve(specifier, context, defaultResolve);
  return res;
}

// Node asks us to load a module
export async function load(url, context, defaultLoad) {
  const result = await defaultLoad(url, context, defaultLoad);
  try {
    const file = fileURLToPath(url);
    if (file.startsWith(ROOT)) record(file);
  } catch { /* ignore */ }
  return result;
}

// On exit, write a de-duplicated txt list (best effort)
process.on('exit', () => {
  try {
    fs.writeFileSync(TXT, Array.from(SEEN).sort().join('\n') + '\n');
  } catch {}
});
