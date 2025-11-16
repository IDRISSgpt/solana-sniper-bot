import fs from 'fs';

const files = process.argv.slice(2);
if (!files.length) {
  console.log('Usage: node scripts/cleanup-jup-aliases.mjs <file...>');
  process.exit(1);
}

for (const f of files) {
  let src;
  try { src = fs.readFileSync(f, 'utf8'); } catch (e) { console.error('! cannot read', f, e.message); continue; }
  let out = src;

  // 1) Drop the bad alias block(s)
  out = out
    .replace(/^\s*\/\/\s*aliases for legacy vars kept in this file\s*\n/mg, '')
    .replace(/^\s*const\s+JUP_BASE_URL\s*=\s*\(typeof\s+JUP_BASE_URL\s*===\s*'undefined'\)\s*\?\s*JUP\s*:\s*JUP_BASE_URL;\s*\n/mg, '')
    .replace(/^\s*const\s+JUPITER_API_URL\s*=\s*\(typeof\s+JUPITER_API_URL\s*===\s*'undefined'\)\s*\?\s*JUP\s*:\s*JUPITER_API_URL;\s*\n/mg, '');

  // 2) If there are old explicit consts for these, normalize them to aliases
  out = out
    .replace(/const\s+JUP_BASE_URL\s*=\s*[^;]+;/g, 'const JUP_BASE_URL = JUP;')
    .replace(/const\s+JUPITER_API_URL\s*=\s*[^;]+;/g, 'const JUPITER_API_URL = JUP;');

  // 3) Ensure safe aliases exist right after the first "const JUP = ..."
  const jupIdx = out.indexOf('const JUP =');
  if (jupIdx !== -1) {
    // Find end of that line
    const lineEnd = out.indexOf('\n', jupIdx);
    const afterJupPos = lineEnd === -1 ? out.length : lineEnd + 1;

    const hasBase = /\bconst\s+JUP_BASE_URL\b/.test(out);
    const hasV6   = /\bconst\s+JUPITER_API_URL\b/.test(out);

    let insert = '';
    if (!hasBase) insert += 'const JUP_BASE_URL = JUP;\n';
    if (!hasV6)   insert += 'const JUPITER_API_URL = JUP;\n';

    if (insert) out = out.slice(0, afterJupPos) + insert + out.slice(afterJupPos);
  }

  if (out !== src) {
    fs.writeFileSync(f + '.bak.precleanup', src);
    fs.writeFileSync(f, out);
    console.log('✓ cleaned', f);
  } else {
    console.log('• no change', f);
  }
}
