// File: dashboard/server.mjs
// Purpose: Web dashboard + API for SniperBot (holdings, PnL, logs, telemetry).
// 2025-10-26 Patch:
// • Added automatic backup-log cleanup (3-day age / 5 GB limit)
// • Fixed console.log syntax at listen block
// • Full backward-compatible behavior

import express from 'express';
import compression from 'compression';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

dotenv.config();

// Durable holdings providers
import { getHoldings } from '../bot/utils/holdings.mjs';
import { listOpen, reconcileAll } from '../tools/positionsStore.mjs';
import { getPnLSummary, getTrades } from '../bot/utils/pnlTracker.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);
app.use(compression());
app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || '512kb' }));

/* ─────────── Security headers / CORS ─────────── */
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }
  next();
});
if (String(process.env.DASHBOARD_CORS ?? 'true') === 'true') {
  const origin = process.env.DASHBOARD_CORS_ORIGIN || '*';
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS,HEAD');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
}

/* ─────────── Helpers ─────────── */
const API_TIMEOUT_MS = Number(process.env.API_TIMEOUT_MS ?? 4000);
const API_MAX_ITEMS = Math.max(1, Math.min(5000, Number(process.env.API_MAX_ITEMS ?? 1000)));
const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
const BACKUPS_DIR = path.resolve(process.cwd(), 'backups');
const MAX_BACKUP_AGE_MS = 3 * 24 * 3600 * 1000; // 3 days
const MAX_BACKUP_TOTAL_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB
const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function csvEscape(v) { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }
function safeJson(res, payload, code = 200) { try { res.status(code).json(payload); } catch { res.status(500).send('JSON_SERIALIZE_ERROR'); } }
async function withTimeout(p, ms, label = 'timeout') {
  if (!ms) return p;
  let t; const timer = new Promise((_r, rej) => (t = setTimeout(() => rej(new Error(label)), ms)));
  return Promise.race([p, timer]).finally(() => clearTimeout(t));
}

/* ─────────── Heartbeat ─────────── */
const HEARTBEAT_FILE = process.env.HEARTBEAT_FILE || path.join(DATA_DIR, 'heartbeat.txt');
const HEARTBEAT_JSON = process.env.HEARTBEAT_JSON || path.join(DATA_DIR, 'heartbeat.json');
const HB_MAX_AGE = Number(process.env.HEARTBEAT_MAX_AGE_MS ?? 180000);
function readHeartbeatMs() {
  let t = 0;
  try {
    if (exists(HEARTBEAT_FILE)) t = Number(fs.readFileSync(HEARTBEAT_FILE, 'utf8').trim());
  } catch {}
  if (!t && exists(HEARTBEAT_JSON)) {
    try {
      const j = JSON.parse(fs.readFileSync(HEARTBEAT_JSON, 'utf8'));
      t = Number(j.t ?? (j.ts ? Date.parse(j.ts) : 0));
    } catch {}
  }
  return Number.isFinite(t) ? t : 0;
}

/* ─────────── Health / Status ─────────── */
app.get(['/health','/api/health','/api/healthz'], (_req,res)=>
  res.json({ok:true,ts:new Date().toISOString(),message:'Sniper is live'})
);
app.get('/api/status', (_req,res)=>{
  const last=readHeartbeatMs(), fresh=last && (Date.now()-last)<=HB_MAX_AGE;
  res.json({status:fresh?'running':'idle',running:!!fresh,paused:false,lastHeartbeat:last});
});
app.get('/status',(_r,res)=>res.redirect(307,'/api/status'));
app.get(['/heartbeat.txt','/data/heartbeat.txt'],(_r,res)=>{
  try{
    if(exists(HEARTBEAT_FILE)){
      res.set('Content-Type','text/plain');return res.send(fs.readFileSync(HEARTBEAT_FILE,'utf8'));
    }res.status(404).send('missing');
  }catch{res.status(500).send('error');}
});

/* ─────────── Holdings API ─────────── */
app.get('/api/holdings',async(req,res)=>{
  try{
    const limit=Math.min(API_MAX_ITEMS,Number(req.query.limit??API_MAX_ITEMS));
    const wrap=['1','true'].includes(String(req.query.wrap??'0'));
    const mem=await withTimeout(getHoldings(),API_TIMEOUT_MS);
    const data=(Array.isArray(mem)&&mem.length)?mem:(await listOpen());
    const out=(data||[]).slice(0,limit);
    return wrap?res.json({holdings:out}):res.json(out);
  }catch(e){res.status(500).json({error:String(e?.message||e)});}
});
app.get('/holdings',(_r,res)=>res.redirect(307,'/api/holdings'));

/* ─────────── Attempts API ─────────── */
app.get('/api/attempts',(_r,res)=>{
  try{
    const f=path.join(DATA_DIR,'attempts.json');
    if(!exists(f))return res.json([]);
    const j=JSON.parse(fs.readFileSync(f,'utf8')||'[]');
    res.json(Array.isArray(j)?j:[]);
  }catch{res.json([]);}
});

/* ─────────── Progress / telemetry snapshot ─────────── */
app.get('/api/progress',async(_r,res)=>{
  try{
    const file=path.join(DATA_DIR,'doctor.log');
    if(!exists(file))return res.json({ok:false,error:'doctor.log missing'});
    const {size}=fs.statSync(file);
    const MAX_SIZE=512*1024*1024; // 512 MB cap
    if(size>MAX_SIZE){
      const base=path.basename(file);
      const destDir=BACKUPS_DIR;
      if(!exists(destDir))fs.mkdirSync(destDir,{recursive:true});
      const dest=path.join(destDir,`${base.replace('.log','')}_${Date.now()}_oversize.log`);
      fs.renameSync(file,dest);
      fs.writeFileSync(file,'');
      return res.json({ok:false,rotated:true,error:`File size ${size}B exceeded ${MAX_SIZE}B; moved to backups.`});
    }
    const start=Math.max(0,size-128*1024);
    const buf=fs.readFileSync(file,{start,end:size});
    const lines=buf.toString('utf8').trim().split(/\r?\n/).filter(Boolean);
    let snap=null;
    for(let i=lines.length-1;i>=0;i--){
      try{const j=JSON.parse(lines[i]);if(j.type==='telemetry_snapshot'){snap=j;break;}}catch{}
    }
    if(!snap)return res.json({ok:false,error:'no telemetry_snapshot found'});
    const d=snap.data||{},q=d.quotas||{};
    res.json({
      ok:true,ts:snap.ts||new Date().toISOString(),
      snapshotAt:d.snapshotAt||null,
      lanes:Object.keys(q),quotas:q,
      quarantinedCount:q.quarantined?.count??0,
      strikesCount:q.strikes?.count??0
    });
  }catch(e){res.status(500).json({ok:false,error:String(e?.message||e)});}
});

/* ─────────── PnL / Trades APIs ─────────── */
app.get('/api/pnl',(req,res)=>{
  try{
    const s=getPnLSummary();
    if((req.query.format||'').toLowerCase()==='csv'){
      const hdr=['time','type','mint','buyAmount','sellAmount','feeBuySol','feeSellSol','profitGross','profitNet','txid'];
      const csv=[hdr].concat(getTrades().map(t=>hdr.map(k=>csvEscape(t[k])))).map(r=>r.join(',')).join('\n');
      res.set('Content-Type','text/csv');return res.send(csv);
    }
    safeJson(res,{realizedNet:s.realizedNet,realizedGross:s.realizedGross,buys:s.buys,sells:s.sells});
  }catch(e){res.status(500).json({error:String(e?.message||e)});}
});
app.get('/api/trades',(_r,res)=>{safeJson(res,{trades:getTrades()});});

/* ─────────── Logs API (PM2) ─────────── */
if(String(process.env.DASHBOARD_ENABLE_LOGS??'true')==='true'){
  const pm2Dir=process.env.PM2_LOG_DIR||path.join(os.homedir(),'.pm2','logs');
  const NAME_RE=/^[a-z0-9._-]+$/i;
  const tail=(f,n=200,b=2*1024*1024)=>new Promise(r=>{
    try{
      if(!exists(f))return r({path:f,exists:false,lines:[]});
      const {size}=fs.statSync(f),start=Math.max(0,size-b);
      const buf=fs.readFileSync(f,{start,end:size});
      const lines=buf.toString('utf8').trim().split(/\r?\n/).slice(-Math.max(1,Math.min(5000,n)));
      r({path:f,exists:true,lines});
    }catch{r({path:f,exists:false,lines:[]});}
  });
  app.get('/api/logs',async(req,res)=>{
    try{
      const raw=(req.query.names??'sniper')+'';
      const names=raw.split(',').map(s=>s.trim()).filter(n=>NAME_RE.test(n)).slice(0,5);
      const lines=Math.max(1,Math.min(5000,Number(req.query.lines??200)));
      const type=(req.query.type??'all').toLowerCase();
      const out=[];
      for(const n of names){
        const o=path.join(pm2Dir,`${n}-out.log`),e=path.join(pm2Dir,`${n}-error.log`);
        out.push({name:n,
          out:(type==='err')?{path:o,exists:exists(o),lines:[]}:(await tail(o,lines)),
          err:(type==='out')?{path:e,exists:exists(e),lines:[]}:(await tail(e,lines))
        });
      }
      res.json({ok:true,dir:pm2Dir,items:out});
    }catch(e){res.status(500).json({ok:false,error:String(e?.message||e)});}
  });
}

/* ─────────── Static dashboard ─────────── */
const staticDir=path.resolve(__dirname);
app.use(express.static(staticDir,{extensions:['html']}));
app.get('/',(_r,res)=>res.sendFile(path.join(staticDir,'index.html')));

/* ─────────── Start ─────────── */
const port=Number(process.env.DASHBOARD_PORT||process.env.PORT||3005);
const host=process.env.DASHBOARD_HOST||'0.0.0.0';
const pm2Name=String(process.env.PM2_APP_NAME||process.env.PM2_NAME||process.env.name||'').toLowerCase();
const force=String(process.env.FORCE_DASHBOARD_LISTEN??'false')==='true';
const enable=String(process.env.WEB_SERVER_ENABLED??process.env.DASHBOARD_ENABLED??'false')==='true';
const isWeb=pm2Name.includes('webhook')||pm2Name.includes('dashboard');
const shouldBind=force||(enable&&(isWeb||!pm2Name));

if(shouldBind){
  app.listen(port,host,()=>console.log(`[dashboard] Listening on http://${host}:${port}`));
}else{
  console.log(`[dashboard] Skipping listen (pm2=${pm2Name||'unknown'})`);
}

/* ─────────── Auto-prune for backups ─────────── */
async function pruneBackups(){
  try{
    if(!exists(BACKUPS_DIR))return;
    const files=fs.readdirSync(BACKUPS_DIR).map(f=>{
      const full=path.join(BACKUPS_DIR,f);
      const st=fs.statSync(full);
      return {full,mtime:st.mtimeMs,size:st.size};
    });
    const now=Date.now();
    // delete old
    for(const f of files){ if(now-f.mtime>MAX_BACKUP_AGE_MS) fs.rmSync(f.full,{force:true}); }
    // size limit
    const remain=fs.readdirSync(BACKUPS_DIR).map(f=>{
      const full=path.join(BACKUPS_DIR,f); const st=fs.statSync(full);
      return {full,size:st.size,mtime:st.mtimeMs};
    }).sort((a,b)=>a.mtime-b.mtime);
    let total=remain.reduce((a,b)=>a+b.size,0);
    while(total>MAX_BACKUP_TOTAL_BYTES && remain.length){
      const del=remain.shift(); fs.rmSync(del.full,{force:true});
      total-=del.size;
    }
  }catch(e){console.error('[dashboard:autoPrune]',e.message);}
}
setInterval(pruneBackups,6*3600*1000); // every 6 h
pruneBackups();

/* ─────────── Safety handlers ─────────── */
process.on('unhandledRejection',r=>console.error('[dashboard] UnhandledRejection:',r));
process.on('uncaughtException',e=>console.error('[dashboard] UncaughtException:',e));
