import http from 'node:http';
import net from 'node:net';
import { config } from './config.js';

/**
 * Free datacenter proxy pool.
 *
 * Free public HTTP proxies are plentiful but mostly dead, so this module:
 *  - fetches IP:port lists from public sources (FREE_PROXY_LIST_URL or built-in),
 *  - health-checks a random sample in parallel through http://ip-api.com/json
 *    (one tiny plain-HTTP request; also gives the country code),
 *  - keeps a small pool of working proxies and hands a random one out per job,
 *  - drops a proxy as soon as a job reports a proxy-level failure, then refills.
 *
 * Enable with PROXY_PROVIDER=list (or leave PROXY_PROVIDER on auto with no
 * ScrapeOps/Decodo credentials configured). Optional country filter:
 * FREE_PROXY_COUNTRY=IN.
 */

const DEFAULT_SOURCES = [
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
  'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text',
];

const LIST_LINE_RE = /^(?:(?:https?|socks[45]?):\/\/)?((?:\d{1,3}\.){3}\d{1,3}):(\d{2,5})(?:[:,\s].*)?$/i;

const pool = new Map(); // "host:port" -> { host, port, country, ms, checkedAt, lastUsedAt }
let refreshing = null;
let lastRefreshAt = 0;
let stats = {
  candidates: 0,
  tested: 0,
  alive: 0,
  sources: 0,
  last_error: '',
  last_refresh_at: null,
  last_duration_ms: 0,
  country_filter: '',
};
let keeper = null;

function parseList(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const m = raw.trim().match(LIST_LINE_RE);
    if (!m) continue;
    const port = Number(m[2]);
    if (port < 1 || port > 65535) continue;
    out.push({ host: m[1], port });
  }
  return out;
}

async function fetchSource(url) {
  try {
    const r = await fetch(url, {
      signal: AbortSignal.timeout(12000),
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36' },
    });
    if (!r.ok) return [];
    return parseList(await r.text());
  } catch {
    return [];
  }
}

/** Plain-HTTP request through the candidate proxy; ip-api.com returns { status, countryCode, query }. */
export function checkHttpProxy(host, port, timeoutMs = 4500) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let req = null;
    const timer = setTimeout(() => { try { req?.destroy(); } catch {} finish({ ok: false, timeout: true }); }, timeoutMs + 500);
    timer.unref?.();
    try {
      req = http.request({
        host,
        port,
        method: 'GET',
        path: 'http://ip-api.com/json?fields=status,countryCode,query',
        timeout: timeoutMs,
        headers: { Host: 'ip-api.com', 'User-Agent': 'Mozilla/5.0', Accept: 'application/json', Connection: 'close' },
      }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; if (data.length > 2000) { try { req.destroy(); } catch {} } });
        res.on('end', () => {
          clearTimeout(timer);
          try {
            const j = JSON.parse(data);
            if (j && j.query && j.status !== 'fail') {
              finish({ ok: true, ip: String(j.query), country: String(j.countryCode || '').toUpperCase(), ms: Date.now() - started });
            } else finish({ ok: false, status: res.statusCode });
          } catch { finish({ ok: false, status: res.statusCode }); }
        });
        res.on('error', () => { clearTimeout(timer); finish({ ok: false }); });
      });
      req.on('timeout', () => { clearTimeout(timer); try { req.destroy(); } catch {} finish({ ok: false, timeout: true }); });
      req.on('error', () => { clearTimeout(timer); finish({ ok: false }); });
      req.end();
    } catch {
      clearTimeout(timer);
      finish({ ok: false });
    }
  });
}

/** Most target sites are HTTPS: require the proxy to support CONNECT (HTTP/1.1 200). */
export function checkHttpsConnect(host, port, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => { try { socket.destroy(); } catch {} finish(false); }, timeoutMs);
    timer.unref?.();
    let buf = '';
    socket.on('connect', () => {
      socket.write('CONNECT api.ipify.org:443 HTTP/1.1\r\nHost: api.ipify.org:443\r\nProxy-Connection: keep-alive\r\n\r\n');
    });
    socket.on('data', (d) => {
      buf += d.toString('latin1');
      if (buf.length >= 12) {
        clearTimeout(timer);
        const ok = /^HTTP\/1\.[01] 200/.test(buf);
        try { socket.destroy(); } catch {}
        finish(ok);
      }
    });
    socket.on('error', () => { clearTimeout(timer); finish(false); });
    socket.on('close', () => { clearTimeout(timer); finish(false); });
  });
}

export function poolStats() {
  return { ...stats, alive: pool.size };
}

/** Fetch + health-check a fresh batch of free proxies. */
export async function refreshProxyPool(reason = 'manual', { force = false, targetAlive = 0, maxCheck = 0 } = {}) {
  const target = Math.max(config.freeProxy.maxAlive, Number(targetAlive) || 0);
  const checkCap = Math.max(config.freeProxy.maxCheck, Number(maxCheck) || 0);
  if (refreshing) return refreshing;
  if (!force && pool.size >= target && Date.now() - lastRefreshAt < config.freeProxy.refreshMinutes * 60000) return pool.size;
  refreshing = (async () => {
    const started = Date.now();
    const urls = config.freeProxy.listUrls.length ? config.freeProxy.listUrls : DEFAULT_SOURCES;
    const candidates = new Map();
    for (const c of parseList(config.freeProxy.inline.replace(/,/g, '\n'))) {
      candidates.set(`${c.host}:${c.port}`, c);
    }
    const fetched = await Promise.allSettled(urls.map(fetchSource));
    for (const f of fetched) {
      if (f.status !== 'fulfilled') continue;
      for (const c of f.value) {
        const k = `${c.host}:${c.port}`;
        if (!candidates.has(k)) candidates.set(k, c);
      }
    }
    const all = [...candidates.values()];
    for (let i = all.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [all[i], all[j]] = [all[j], all[i]];
    }
    const sample = all.slice(0, checkCap);
    const found = [];
    const filterCountry = config.freeProxy.country;
    let idx = 0;
    let tested = 0;
    async function worker() {
      while (idx < sample.length && found.length < target) {
        const c = sample[idx++];
        tested++;
        const res = await checkHttpProxy(c.host, c.port, config.freeProxy.timeoutMs);
        if (res.ok) {
          const country = res.country || '';
          if ((!filterCountry || country === filterCountry) && await checkHttpsConnect(c.host, c.port, config.freeProxy.timeoutMs)) {
            found.push({ host: c.host, port: c.port, country, ms: res.ms, checkedAt: Date.now(), lastUsedAt: 0 });
          }
        }
      }
    }
    await Promise.all(Array.from({ length: config.freeProxy.concurrency }, worker));
    if (found.length > 0) {
      pool.clear();
      for (const p of found) pool.set(`${p.host}:${p.port}`, p);
      lastRefreshAt = Date.now();
    } else if (pool.size === 0) {
      lastRefreshAt = Date.now();
    }
    stats = {
      candidates: all.length,
      tested,
      alive: pool.size,
      sources: urls.length,
      last_error: '',
      last_refresh_at: new Date().toISOString(),
      last_duration_ms: Date.now() - started,
      country_filter: filterCountry || '',
    };
    console.log(`[proxypool] ${reason}: ${pool.size} alive (tested ${tested} of ${all.length} candidates from ${urls.length} sources, ${stats.last_duration_ms} ms)`);
    return pool.size;
  })();
  try {
    return await refreshing;
  } catch (err) {
    stats.last_error = String(err?.message || err).slice(0, 160);
    return pool.size;
  } finally {
    refreshing = null;
  }
}

/**
 * Called before a job: if the pool is empty wait for a refresh; if it is smaller
 * than `desired` (big order) refresh a bigger sample in the background.
 */
export async function ensureProxyPool(desired = 0) {
  const want = Math.max(config.freeProxy.maxAlive, Number(desired) || 0);
  if (pool.size > 0) {
    if (pool.size < want && !refreshing) {
      refreshProxyPool('demand', { force: true, targetAlive: want, maxCheck: Math.min(6000, Math.max(config.freeProxy.maxCheck, want * 22)) }).catch(() => {});
    } else if (Date.now() - lastRefreshAt > config.freeProxy.refreshMinutes * 60000 && !refreshing) {
      refreshProxyPool('stale').catch(() => {});
    }
    return pool.size;
  }
  const maxCheck = Math.min(6000, Math.max(config.freeProxy.maxCheck, want * 22));
  return refreshProxyPool('empty', { force: true, targetAlive: want, maxCheck });
}

/** Pick a random working proxy, preferring ones not used in the last 90 s and not in `exclude`. */
export function pickFreeProxy(exclude) {
  if (!pool.size) return null;
  const now = Date.now();
  let entries = [...pool.values()];
  if (exclude && exclude.size) {
    const ex = new Set([...exclude].map((s) => String(s).replace(/^https?:\/\//, '')));
    const remaining = entries.filter((p) => !ex.has(`${p.host}:${p.port}`));
    if (remaining.length) entries = remaining;
  }
  const fresh = entries.filter((p) => now - (p.lastUsedAt || 0) > 90000);
  if (fresh.length) entries = fresh;
  entries.sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
  const top = entries.slice(0, Math.max(1, Math.min(3, entries.length)));
  const chosen = top[Math.floor(Math.random() * top.length)];
  chosen.lastUsedAt = now;
  return { server: `http://${chosen.host}:${chosen.port}` };
}

function proxyKey(proxy) {
  const m = String(proxy?.server || '').match(/^(?:https?:\/\/)?((?:\d{1,3}\.){3}\d{1,3}):(\d{2,5})$/i);
  return m ? `${m[1]}:${m[2]}` : null;
}

/** Report the outcome of a job that used a free proxy; dead ones are dropped and the pool refills. */
export function reportFreeProxyResult(proxy, ok) {
  const key = proxyKey(proxy);
  if (!key) return;
  if (ok) {
    const p = pool.get(key);
    if (p) { p.lastUsedAt = Date.now(); }
    return;
  }
  pool.delete(key);
  if (pool.size < Math.max(2, Math.ceil(config.freeProxy.maxAlive / 2)) && !refreshing) {
    refreshProxyPool('refill').catch(() => {});
  }
}

/** Start periodic background refresh; returns a promise for the initial warm-up. */
export function startProxyPoolKeeper() {
  if (!keeper) {
    const everyMs = Math.max(1, config.freeProxy.refreshMinutes) * 60000;
    keeper = setInterval(() => {
      if (!config.proxyEnabled) return;
      refreshProxyPool('interval').catch(() => {});
    }, everyMs);
    keeper.unref?.();
  }
  return refreshProxyPool('startup').catch(() => 0);
}
