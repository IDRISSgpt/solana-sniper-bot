// scripts/doctor-quiet.mjs
import 'dotenv/config';
import fs from 'fs';
import path from 'path';

const p = (...x) => path.join(process.cwd(), ...x);
const exists = f => fs.existsSync(f);
const read = f => exists(f) ? fs.readFileSync(f,'utf8') : '';

function kv(label, obj) {
  const json = JSON.stringify(obj, null, 2);
  console.log(`\n=== ${label} ===\n${json}`);
}

function lines(label, str, n=200) {
  if (!str) return;
  const arr = str.trim().split('\n');
  const tail = arr.slice(-n).join('\n');
  console.log(`\n=== ${label} (last ${Math.min(n,arr.length)} lines) ===\n${tail}\n`);
}

(async () => {
  // 1) Env gates
  kv('ENV GATES', {
    TG_DISABLE_POLLING: process.env.TG_DISABLE_POLLING,
    TELEGRAM_ONLY_BUYSELL: process.env.TELEGRAM_ONLY_BUYSELL,
    TG_BASE_SILENT: process.env.TG_BASE_SILENT,
    MINT_TG_NOTIFY: process.env.MINT_TG_NOTIFY,
    ULTRA_ENABLED: process.env.ULTRA_ENABLED,
    NO_JUPITER: process.env.NO_JUPITER,
    ALLOW_JUP_FALLBACK: process.env.ALLOW_JUP_FALLBACK,
    LP_MIN_SOL: process.env.LP_MIN_SOL,
    SLIPPAGE_MAX_BPS: process.env.SLIPPAGE_MAX_BPS,
    WS_LIQ_PROBE_ENABLED: process.env.WS_LIQ_PROBE_ENABLED,
    RETRY_WINDOW_MS: process.env.RETRY_WINDOW_MS,
    RPC_URL: process.env.RPC_URL,
    HELIUS_API_KEY: !!process.env.HELIUS_API_KEY,
    JUP_API_KEY: !!process.env.JUP_API_KEY,
  });

  // 2) Heartbeats
  const hbDir = p('data','heartbeats');
  let hb = {};
  if (exists(hbDir)) {
    for (const f of fs.readdirSync(hbDir)) {
      if (!f.endsWith('.json')) continue;
      const full = p('data','heartbeats',f);
      try { hb[f] = JSON.parse(read(full)); } catch { hb[f] = 'bad json'; }
    }
  }
  kv('HEARTBEATS', hb);

  // 3) Req meter
  const meter = read(p('data','metrics','req-meter.json'));
  lines('REQ-METER', meter, 80);

  // 4) State/backoffs
  const stateDir = p('data','state');
  let stateList = [];
  if (exists(stateDir)) {
    const walk = (d) => {
      for (const name of fs.readdirSync(d)) {
        const full = path.join(d,name);
        const stat = fs.statSync(full);
        if (stat.isDirectory()) walk(full);
        else stateList.push({file: full.replace(process.cwd()+'/',''), mtime: stat.mtime});
      }
    };
    walk(stateDir);
  }
  kv('STATE FILES (cooldowns/backoffs/etc.)', stateList.slice(-50));

  // 5) Attempts/missed/positions snapshots if dashboard dumped files exist
  const attempts = read(p('data','attempts.json'));
  const missed   = read(p('data','missed.json'));
  const positions= read(p('data','positions.json'));
  lines('ATTEMPTS.json', attempts, 20);
  lines('MISSED.json',   missed,   20);
  lines('POSITIONS.json',positions,20);

  // 6) Recent stdout captures, if you tee logs to files (optional)
  for (const guess of [
    p('logs','sniper.out.log'),
    p('logs','webhook.out.log'),
    p('logs','autosell.out.log'),
  ]) if (exists(guess)) lines(path.basename(guess), read(guess), 120);

  console.log('\n✅ doctor-quiet done.');
})();
