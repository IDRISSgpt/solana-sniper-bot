import fs from 'fs';

const files = process.argv.slice(2);
if (!files.length) {
  console.log('Usage: node scripts/fix-free-(typeof attempt!=='undefined' ? attempt : 1).mjs <file...>');
  process.exit(1);
}

for (const f of files) {
  let src;
  try { src = fs.readFileSync(f, 'utf8'); } catch (e) { console.error('! cannot read', f, e.message); continue; }

  // Replace bare `(typeof attempt!=='undefined' ? attempt : 1)` usages that are NOT variable declarations with a safe fallback.
  const rx = /(?<!\bconst\s|\blet\s|\bvar\s)\battempt\b/g;
  const out = src.replace(rx, "(typeof (typeof attempt!=='undefined' ? attempt : 1)!=='undefined' ? (typeof attempt!=='undefined' ? attempt : 1) : 1)");

  if (out !== src) {
    fs.writeFileSync(f + '.bak.preAttemptFix', src);
    fs.writeFileSync(f, out);
    console.log('✓ patched', f);
  } else {
    console.log('• no change', f);
  }
}
