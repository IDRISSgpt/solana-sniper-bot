// File: scripts/testImports.mjs
// Purpose: detect missing or broken import paths across all .mjs files
// Usage:   node scripts/testImports.mjs
//
// This will recursively scan ./bot and ./scripts directories,
// attempt to resolve every imported module, and report any that fail.

import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

const ROOT = process.cwd();
const SRC_DIRS = ['bot', 'scripts'];
const EXT = '.mjs';

function walk(dir) {
  let results = [];
  const list = fs.readdirSync(dir);
  for (const file of list) {
    const full = path.join(dir, file);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) results = results.concat(walk(full));
    else if (file.endsWith(EXT)) results.push(full);
  }
  return results;
}

function extractImports(content) {
  const regex = /import\s+(?:[\s\S]*?)\s+from\s+['"](.+?)['"]/g;
  const imports = [];
  let match;
  while ((match = regex.exec(content))) imports.push(match[1]);
  return imports;
}

function resolveImport(fromFile, importPath) {
  try {
    if (importPath.startsWith('.')) {
      // Resolve relative imports
      const resolved = path.resolve(path.dirname(fromFile), importPath);
      const withExt = fs.existsSync(resolved)
        ? resolved
        : fs.existsSync(`${resolved}.mjs`)
        ? `${resolved}.mjs`
        : null;
      return withExt ? null : `❌ Missing file: ${importPath}`;
    } else {
      // Node or package imports are fine
      return null;
    }
  } catch (e) {
    return `❌ Error resolving: ${importPath} (${e.message})`;
  }
}

async function main() {
  console.log('🔍 Scanning imports...\n');
  let total = 0;
  let broken = 0;

  for (const dir of SRC_DIRS) {
    if (!fs.existsSync(dir)) continue;
    const files = walk(dir);
    for (const file of files) {
      total++;
      const content = fs.readFileSync(file, 'utf8');
      const imports = extractImports(content);
      const problems = [];
      for (const imp of imports) {
        const result = resolveImport(file, imp);
        if (result) problems.push(result);
      }
      if (problems.length) {
        console.log(`\n⚠️  In ${file.replace(ROOT + '/', '')}:`);
        for (const p of problems) console.log('   ', p);
        broken++;
      }
    }
  }

  if (!broken) console.log('\n✅ All imports resolved successfully.');
  else console.log(`\n❗ Found ${broken} files with broken imports.`);

  console.log('\nDone.');
}

main().catch((err) => console.error('Fatal:', err));
