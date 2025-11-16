import fs from 'fs';

const files = process.argv.slice(2);
if (!files.length) {
  console.log('Usage: node scripts/fix-429-host.mjs <file...>');
  process.exit(1);
}

for (const f of files) {
  let src;
  try { src = fs.readFileSync(f, 'utf8'); } catch (e) { console.error('! cannot read', f, e.message); continue; }

  // only touch files that log the old host
  if (!/report429Host\(['"]quote-api\.jup\.ag['"]/.test(src)) { console.log('• no hardcoded 429 host in', f); continue; }

  // choose a symbol that exists in this file to build URL from
  const candidates = ['JUP','JUP_BASE_URL','JUPITER_API_URL','BASE','JUP_BASE'];
  const sym = candidates.find(s => new RegExp(`\\bconst\\s+${s}\\b`).test(src) || new RegExp(`\\b${s}\\b`).test(src)) || 'JUP';

  // replace the hard-coded host with a dynamic one
  const replaced = src.replace(
    /report429Host\(['"]quote-api\.jup\.ag['"]/g,
    `report429Host((() => { try { return new URL(${sym}).host; } catch { return 'lite-api.jup.ag'; } })())`
  );

  if (replaced !== src) {
    fs.writeFileSync(f + '.bak.429host', src);
    fs.writeFileSync(f, replaced);
    console.log('✓ fixed 429 host label in', f, `→ using ${sym}`);
  } else {
    console.log('• no change', f);
  }
}
