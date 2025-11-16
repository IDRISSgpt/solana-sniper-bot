// File: bot/utils/notTradableStore.mjs
// Purpose: Persistently mark mints as "dead" (forever or TTL) to avoid wasting credits.
// Atomic writes, simple schema, and a few helpers.

import fs from 'fs';
import path from 'path';

const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
const FILE = path.join(DATA_DIR, 'notTradable.json');

function safeReadJson(file) {
  try {
    const s = fs.readFileSync(file, 'utf8');
    return JSON.parse(s || '{}');
  } catch {
    return {};
  }
}

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function atomicWriteJson(file, obj) {
  ensureDir();
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const data = JSON.stringify(obj, null, 2);
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, file);
}

function now() { return Date.now(); }

let cache = safeReadJson(FILE);

export function loadStore() {
  cache = safeReadJson(FILE);
  return cache;
}

export function saveStore() {
  atomicWriteJson(FILE, cache);
}

export function getRecord(mint) {
  return cache[mint] || null;
}

export function isParked(mint) {
  const r = getRecord(mint);
  if (!r) return false;
  if (r.forever) return true;
  if (typeof r.until === 'number' && r.until > now()) return true;
  if (r.until && r.until <= now()) {
    delete cache[mint];
    saveStore();
    return false;
  }
  return false;
}

export function markForever(mint, reason = 'dead') {
  cache[mint] = {
    forever: true,
    reason,
    updatedAt: now(),
    failCounts: cache[mint]?.failCounts || {},
    lastOkAt: cache[mint]?.lastOkAt || 0,
  };
  saveStore();
  return cache[mint];
}

export function markTemp(mint, ttlMs, reason = 'not-tradable-ttl') {
  const until = now() + Math.max(1, ttlMs);
  cache[mint] = {
    forever: false,
    until,
    reason,
    updatedAt: now(),
    failCounts: cache[mint]?.failCounts || {},
    lastOkAt: cache[mint]?.lastOkAt || 0,
  };
  saveStore();
  return cache[mint];
}

export function recordOk(mint) {
  cache[mint] = {
    ...(cache[mint] || {}),
    forever: false,
    until: 0,
    reason: 'ok',
    updatedAt: now(),
    lastOkAt: now(),
    failCounts: {},
  };
  saveStore();
}

export function bumpFail(mint, venue) {
  const r = cache[mint] || {};
  r.failCounts = r.failCounts || {};
  r.failCounts[venue] = (r.failCounts[venue] || 0) + 1;
  r.failCounts._total = (r.failCounts._total || 0) + 1;
  r.updatedAt = now();
  cache[mint] = r;
  saveStore();
  return r.failCounts;
}

export function getFailTotal(mint) {
  return cache[mint]?.failCounts?._total || 0;
}

export function listAll() {
  return { ...cache };
}
