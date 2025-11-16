// scripts/patch-jup-files.mjs
// Patches files to:
//  - prefer JUP_BASE_URL (default https://lite-api.jup.ag)
//  - switch /v6/{quote,swap} -> /swap/v1/{quote,swap}
//  - upgrade minimal JUP headers to full Origin/UA/Accept(+x-api-key)
import fs from 'fs';

const files = process.argv.slice(2);
if (!files.length) {
  console.log('Usage: node scripts/patch-jup-files.mjs <file1> <file2> ...');
  process.exit(1);
}
for (const f of files) {
  let src; try { src = fs.readFileSync(f, 'utf8'); } catch (e) { console.error('! cannot read', f, e.message); continue; }
  let out = src;

  // Prefer JUP_BASE_URL first; default to lite-api
  out = out
    .replace(
      /const\s+JUP(?:ITER_)?(?:API_)?URL\s*=\s*\((?:process\.env\.JUP_V6_BASE_URL\s*\|\|\s*)?process\.env\.JUP_BASE_URL[^;]+?quote-api\.jup\.ag[^;]+;/g,
      "
const JUP = (process.env.JUP_BASE_URL || process.env.JUP_V6_BASE_URL || 'https://lite-api.jup.ag').replace(/\\/\\/+$/,'');"
const JUP_BASE_URL = JUP;
const JUPITER_API_URL = JUP;
    )
    .replace(/const\s+JUP\s*=\s*['"]https:\/\/quote-api\.jup\.ag['"]\s*;/g,
      "const JUP = (process.env.JUP_BASE_URL || 'https://lite-api.jup.ag').replace(/\\/\\/+$/,'');");

  // Swap endpoints
  out = out.replace(/\/v6\/quote/g, '/swap/v1/quote')
           .replace(/\/v6\/swap/g,  '/swap/v1/swap');

  // Headers: ensure Origin/UA/Accept + x-api-key if provided
  out = out.replace(
    /const\s+JUP_HEADERS\s*=\s*\{[^}]*\}\s*;/g,
    "const JUP_HEADERS = { Origin: 'https://jup.ag', 'User-Agent': 'Mozilla/5.0', Accept: 'application/json', ...(process.env.JUP_API_KEY ? { 'x-api-key': process.env.JUP_API_KEY } : {}) };"
  );

  if (out !== src) {
    fs.writeFileSync(f + '.bak.prejup', src);
    fs.writeFileSync(f, out);
    console.log('✓ patched', f);
  } else {
    console.log('• no change', f);
  }
}
