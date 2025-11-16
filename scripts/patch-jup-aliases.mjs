// Adds aliases after `const JUP = ...` if the file still *uses* JUP_BASE_URL or JUPITER_API_URL
import fs from 'fs';

const files = process.argv.slice(2);
if (!files.length) {
  console.log('Usage: node scripts/patch-jup-aliases.mjs <file...>');
  process.exit(1);
}

for (const f of files) {
  let src;
  try { src = fs.readFileSync(f, 'utf8'); } catch (e) { console.error('! cannot read', f, e.message); continue; }

  if (!/const\s+JUP\s*=/.test(src)) { console.log('• no JUP const in', f); continue; }

  const needsBase = /\bJUP_BASE_URL\b/.test(src) && !/const\s+JUP_BASE_URL\b/.test(src);
  const needsV6   = /\bJUPITER_API_URL\b/.test(src) && !/const\s+JUPITER_API_URL\b/.test(src);
  if (!needsBase && !needsV6) { console.log('• no alias needed', f); continue; }

  const insertAt = src.indexOf('const JUP =');
  const before = src.slice(0, insertAt);
  const after  = src.slice(insertAt);

  const alias =
    '\n// aliases for legacy vars kept in this file\n' +
    (needsBase ? "const JUP_BASE_URL = JUP;\n" : '') +
    (needsV6   ? "const JUPITER_API_URL = JUP;\n" : '');

  const out = before + alias + after;
  fs.writeFileSync(f + '.bak.prealias', src);
  fs.writeFileSync(f, out);
  console.log('✓ aliased', f, needsBase ? '[JUP_BASE_URL]' : '', needsV6 ? '[JUPITER_API_URL]' : '');
}
