import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';

/**
 * Disk + memory cache for browser-worker static assets (JS bundles, CSS,
 * captcha images). Keyed by exact URL; shared across proxy sessions, so the
 * heavy app bundle is transferred through the residential proxy only once and
 * every later signup (with its own new IP) replays it from local disk.
 */
const mem = new Map(); // key -> { status, ct, acao, body: Buffer, at, size }
let memBytes = 0;
let storeCount = 0;

const dir = () => path.join(config.dataDir, 'browser-cache');
const keyOf = (url) => crypto.createHash('sha1').update(String(url)).digest('hex');
const ttlMs = () => config.browserCacheTtlMinutes * 60 * 1000;
const maxDisk = () => config.browserCacheMaxMb * 1024 * 1024;
// Keep the in-RAM hot set small (≤ 64 MB) even with a 400 MB disk cache.
const maxMem = () => Math.min(64, config.browserCacheMaxMb) * 1024 * 1024;

function pruneMem() {
  const limit = maxMem();
  while (memBytes > limit && mem.size) {
    const k = mem.keys().next().value;
    const e = mem.get(k);
    mem.delete(k);
    memBytes -= e.size || 0;
  }
}

function sweepDisk() {
  try {
    const d = dir();
    if (!fs.existsSync(d)) return;
    const files = fs.readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => {
      const full = path.join(d, f);
      const st = fs.statSync(full);
      return { full, mtime: st.mtimeMs, size: st.size };
    });
    let total = files.reduce((s, f) => s + f.size, 0);
    const limit = maxDisk();
    if (total <= limit) return;
    files.sort((a, b) => a.mtime - b.mtime);
    for (const f of files) {
      if (total <= limit) break;
      try { fs.unlinkSync(f.full); total -= f.size; } catch {}
    }
  } catch {}
}

export function cacheLookup(url) {
  if (!config.browserCache) return null;
  const k = keyOf(url);
  let e = mem.get(k) || null;
  if (!e) {
    try {
      const f = path.join(dir(), k + '.json');
      if (fs.existsSync(f)) {
        const st = fs.statSync(f);
        if (Date.now() - st.mtimeMs > ttlMs()) {
          try { fs.unlinkSync(f); } catch {}
        } else {
          const j = JSON.parse(fs.readFileSync(f, 'utf8'));
          const body = Buffer.from(j.body || '', 'base64');
          e = { status: j.status || 200, ct: j.ct || '', acao: j.acao || '', body, at: j.at || st.mtimeMs, size: body.length };
          mem.set(k, e);
          memBytes += e.size;
          pruneMem();
        }
      }
    } catch {}
  }
  if (!e) return null;
  if (Date.now() - (e.at || 0) > ttlMs()) {
    mem.delete(k);
    memBytes -= e.size || 0;
    return null;
  }
  return e;
}

export function cacheStore(url, { status, ct, acao, body }) {
  if (!config.browserCache) return;
  if (status !== 200 || !body || !body.length) return;
  if (body.length > 8 * 1024 * 1024) return;
  const k = keyOf(url);
  const e = { status, ct: ct || '', acao: acao || '', body, at: Date.now(), size: body.length };
  const prev = mem.get(k);
  if (prev) memBytes -= prev.size || 0;
  mem.set(k, e);
  memBytes += e.size;
  pruneMem();
  storeCount++;
  setImmediate(() => {
    try {
      fs.mkdirSync(dir(), { recursive: true });
      fs.writeFileSync(path.join(dir(), k + '.json'), JSON.stringify({ url: String(url).slice(0, 300), status, ct: e.ct, acao: e.acao, at: e.at, body: body.toString('base64') }));
      if (storeCount % 25 === 0) sweepDisk();
    } catch {}
  });
}

export function clearBrowserCache() {
  mem.clear();
  memBytes = 0;
  try { for (const f of fs.readdirSync(dir())) { if (f.endsWith('.json')) fs.unlinkSync(path.join(dir(), f)); } } catch {}
}

export function cacheInfo() {
  let files = 0; let bytes = 0;
  try {
    const d = dir();
    if (fs.existsSync(d)) for (const f of fs.readdirSync(d)) { if (f.endsWith('.json')) { files++; bytes += fs.statSync(path.join(d, f)).size; } }
  } catch {}
  return { enabled: config.browserCache, entries: files, disk_mb: Math.round((bytes / 1048576) * 10) / 10, max_mb: config.browserCacheMaxMb, ttl_minutes: config.browserCacheTtlMinutes, mem_entries: mem.size };
}
