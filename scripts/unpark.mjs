import fs from "fs";
import path from "path";
const mint = process.argv[2];
if (!mint) { console.error("Usage: node scripts/unpark.mjs <mint>"); process.exit(1); }

const ROOT = path.resolve(process.cwd(), "data");
const file = path.join(ROOT, "notTradable.json");
if (!fs.existsSync(file)) { console.log("notTradable.json not found."); process.exit(0); }

const data = JSON.parse(fs.readFileSync(file, "utf8"));
if (data[mint]) {
  delete data[mint];
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  console.log(`✅ Unparked ${mint}`);
} else {
  console.log(`ℹ️ ${mint} not in notTradable.json — clearing cooldown cache`);
}
try { fs.unlinkSync(path.join(ROOT, "cooldown.json")); } catch {}
