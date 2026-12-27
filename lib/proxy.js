import { config, proxyConfigured, proxyProvider } from './config.js';
import { ensureProxyPool, pickFreeProxy, poolStats, reportFreeProxyResult } from './proxyPool.js';

/**
 * Proxy builders.
 *
 *  Decodo (gate.decodo.com:7000) — username grammar:
 *    user-<base>-country-<cc>-session-<id>-sessionduration-<minutes>
 *
 *  ScrapeOps Residential Proxy Aggregator (residential-proxy.scrapeops.io:8181) —
 *    password = API key; advanced options are appended to the username with dots:
 *    scrapeops.country=<cc>.sticky_session=<0-10000>.session_timeout=<minutes>
 *
 *  Free datacenter pool (list) — public HTTP proxies (lib/proxyPool.js), a random
 *  working IP per job.
 *
 *  Hybrid — free datacenter IP first, paid residential (ScrapeOps/Decodo) as the
 *  automatic fallback when the free IPs fail (see lib/queue.js).
 */

function sessionId() {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 12; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

export function newSessionId() {
  return sessionId();
}

/**
 * ScrapeOps sticky_session accepts an integer 0–10000. Hand out sequential
 * unique numbers to distinct session strings so "different IP per signup" never
 * collides on the same sticky_session within orders; the same session string
 * (shared "same IP" orders) maps to the same number.
 */
const scrapeopsNumbers = new Map();
let nextScrapeopsNumber = 1 + Math.floor(Math.random() * 10000);
function scrapeopsSessionNumber(session) {
  if (!session) return 1 + Math.floor(Math.random() * 10000);
  if (scrapeopsNumbers.has(session)) return scrapeopsNumbers.get(session);
  const n = nextScrapeopsNumber;
  nextScrapeopsNumber = (nextScrapeopsNumber % 10000) + 1;
  scrapeopsNumbers.set(session, n);
  if (scrapeopsNumbers.size > 6000) {
    const oldest = scrapeopsNumbers.keys().next().value;
    scrapeopsNumbers.delete(oldest);
  }
  return n;
}

/** True when the proxy object is a plain IP:port proxy from the free datacenter pool. */
export function isFreeProxy(proxy) {
  return /^https?:\/\/(?:\d{1,3}\.){3}\d{1,3}:\d{2,5}\/?$/i.test(String(proxy?.server || ''));
}

/* ------------------------------------------------------------------ */
/* Proxyma (proxy.proxyma.io)                                          */
/* ------------------------------------------------------------------ */

let proxymaCreds = null; // { apiKey, username, password, host, at }
let proxymaPending = null;
const PROXYMA_CREDS_TTL_MS = 30 * 60 * 1000;

/** Fetch (and cache) gateway credentials for the configured Proxyma API key. */
export async function ensureProxymaCreds(force = false) {
  const apiKey = String(config.proxyma.apiKey || '').trim();
  if (!apiKey) return null;
  const country = String(config.proxyma.country || 'ANY').trim().toUpperCase();
  if (!force && proxymaCreds && proxymaCreds.apiKey === apiKey && proxymaCreds.country === country && Date.now() - proxymaCreds.at < PROXYMA_CREDS_TTL_MS) return proxymaCreds;
  if (proxymaPending) return proxymaPending;
  proxymaPending = (async () => {
    const H = { 'api-key': apiKey, accept: 'application/json', 'user-agent': 'Mozilla/5.0' };
    const pkgRes = await fetch('https://api.proxyma.io/api/reseller/get/packages', { headers: H, signal: AbortSignal.timeout(15000) });
    const pkgJson = await pkgRes.json();
    const pkgs = pkgJson?.result?.data || [];
    const active = pkgs.find((p) => String(p.status || '').toLowerCase() === 'active') || pkgs[0];
    const pkg = active?.package_key || '';
    if (!pkg) throw new Error('Proxyma: no active package on this API key');
    let creds = null;
    // Country-targeted list (e.g. India): find or create a Proxyma proxy list
    // ("india-in", custom country IN) and use its gateway credentials/ports.
    if (country && country !== 'ANY' && country !== 'WORLD' && country !== 'WORLD-MIX') {
      const parseEntry = (s) => { const m = String(s || '').match(/^([^:]+):([^@]+)@([^:]+):(\d+)$/); return m ? { username: m[1], password: m[2], host: m[3], port: Number(m[4]) } : null; };
      const normalizeLists = (j) => { const d = j?.result?.data; return Array.isArray(d) ? d : (d?.lists || d?.data || []); };
      const listName = config.proxyma.listName || (country === 'IN' ? 'india-in' : `sp-${country.toLowerCase()}`);
      try {
        const getLists = async () => normalizeLists(await (await fetch(`https://api.proxyma.io/api/reseller/get/lists?package_key=${encodeURIComponent(pkg)}`, { headers: H, signal: AbortSignal.timeout(15000) })).json());
        const nameOf = (l) => String(l['List name'] || l.list_name || l.name || '');
        let lists = await getLists();
        let found = lists.find((l) => nameOf(l).toLowerCase() === listName.toLowerCase());
        if (!found) {
          const login = `sp${country.toLowerCase()}01`;
          const cr = await fetch(`https://api.proxyma.io/api/reseller/create/proxy?package_key=${encodeURIComponent(pkg)}`, {
            method: 'POST', headers: { ...H, 'content-type': 'application/json' },
            body: JSON.stringify({ package_key: pkg, list_name: listName, list_login: login, rotation_period: 0, location_preset: 'custom', country_code: country, format: 1 }),
            signal: AbortSignal.timeout(20000),
          });
          const cj = await cr.json().catch(() => null);
          const cd = cj?.result?.data;
          const plist = Array.isArray(cd?.proxy_list) ? cd.proxy_list : [];
          const first = parseEntry(plist[0]);
          if (first) {
            const ports = plist.map((e) => parseEntry(e)?.port).filter((n) => n > 0);
            creds = { username: first.username, password: first.password, host: first.host, portStart: Math.min(...ports), portEnd: Math.max(...ports), list: listName };
          }
          if (!creds) { lists = await getLists(); found = lists.find((l) => nameOf(l).toLowerCase() === listName.toLowerCase()); }
        }
        if (found && !creds) {
          const lname = found['List name'] || found.list_name || found.name || listName;
          const lid = found['List id'] || found.list_id || found.id;
          const pr = await (await fetch(`https://api.proxyma.io/api/reseller/get/proxy?package_key=${encodeURIComponent(pkg)}&list_name=${encodeURIComponent(lname)}&list_id=${encodeURIComponent(lid)}`, { headers: H, signal: AbortSignal.timeout(20000) })).json();
          const entries = pr?.result?.data || [];
          const first = parseEntry(entries[0]);
          if (first) {
            const ports = entries.map((e) => parseEntry(e)?.port).filter((n) => n > 0);
            creds = { username: first.username, password: first.password, host: first.host, portStart: Math.min(...ports), portEnd: Math.max(...ports), list: lname };
          }
        }
      } catch (err) {
        console.error('[proxy] Proxyma country list failed, falling back to worldwide pool:', String(err?.message || err).slice(0, 120));
      }
    }
    if (!creds) {
      const toolsRes = await fetch(`https://api.proxyma.io/api/reseller/get/api_tools/${encodeURIComponent(pkg)}`, { headers: H, signal: AbortSignal.timeout(15000) });
      const toolsJson = await toolsRes.json();
      const httpsUrl = toolsJson?.result?.data?.HTTPS || '';
      if (!httpsUrl) throw new Error('Proxyma: api_tools returned no HTTPS proxy URL');
      const u = new URL(httpsUrl);
      creds = { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password), host: u.hostname || config.proxyma.host, portStart: Number(u.port) || config.proxyma.portStart, portEnd: config.proxyma.portEnd, list: '' };
    }
    proxymaCreds = { apiKey, ...creds, country, package_key: pkg, at: Date.now() };
    return proxymaCreds;
  })();
  try { return await proxymaPending; } catch { return proxymaCreds && proxymaCreds.apiKey === apiKey && proxymaCreds.country === country ? proxymaCreds : null; } finally { proxymaPending = null; }
}

function proxymaPortForSession(session) {
  const start = (proxymaCreds && proxymaCreds.portStart) || config.proxyma.portStart;
  const end = Math.max(start, (proxymaCreds && proxymaCreds.portEnd) || config.proxyma.portEnd);
  const span = end - start + 1;
  if (!session) return start + Math.floor(Math.random() * span);
  let h = 5381;
  for (let i = 0; i < session.length; i++) h = ((h * 33) ^ session.charCodeAt(i)) >>> 0;
  return start + (h % span);
}

/** Build a Proxyma gateway proxy for `session` (each session gets its own port → own rotating IP). */
export function buildProxymaProxy(session) {
  const apiKey = String(config.proxyma.apiKey || '').trim();
  if (!apiKey || !proxymaCreds || proxymaCreds.apiKey !== apiKey) return null;
  const host = proxymaCreds.host || config.proxyma.host;
  const port = proxymaPortForSession(session);
  return { server: `http://${host}:${port}`, username: proxymaCreds.username, password: proxymaCreds.password, proxyma: true };
}

function paidProvider() {
  const s = config.proxyProviderSetting;
  const hasDecodo = Boolean(config.decodo.username && config.decodo.password);
  const hasProxyma = Boolean(config.proxyma.apiKey);
  const hasScrapeops = Boolean(config.scrapeops.apiKey);
  if (s === 'decodo') return hasDecodo ? 'decodo' : 'none';
  if (s === 'proxyma') return hasProxyma ? 'proxyma' : 'none';
  if (s === 'scrapeops') return hasScrapeops ? 'scrapeops' : 'none';
  if (hasDecodo) return 'decodo';
  if (hasProxyma) return 'proxyma';
  if (hasScrapeops) return 'scrapeops';
  return 'none';
}

/** Build a Decodo, Proxyma or ScrapeOps residential proxy (sticky session per `session`). */
export function buildResidentialProxy(session) {
  const paid = paidProvider();
  if (paid === 'proxyma') return buildProxymaProxy(session);
  if (paid === 'decodo') {
    const d = config.decodo;
    let user = d.username.trim();
    if (!user.startsWith('user-')) user = `user-${user}`;
    let username = user;
    if (d.country) username += `-country-${d.country}`;
    if (session) username += `-session-${session}`;
    username += `-sessionduration-${d.duration}`;
    return { server: `http://${d.host}:${d.port}`, username, password: d.password };
  }
  if (paid === 'scrapeops') {
    const s = config.scrapeops;
    let username = 'scrapeops';
    if (s.country) username += `.country=${s.country}`;
    if (session) username += `.sticky_session=${scrapeopsSessionNumber(session)}.session_timeout=${s.duration}`;
    if (s.mobile) username += '.mobile=true';
    return { server: `http://${s.host}:${s.port}`, username, password: s.apiKey };
  }
  return null;
}

export function buildProxy(session) {
  if (!proxyConfigured()) return null;
  const provider = proxyProvider();
  if (provider === 'decodo' || provider === 'proxyma' || provider === 'scrapeops') return buildResidentialProxy(session);
  if (provider === 'list') return pickFreeProxy();
  if (provider === 'hybrid') return pickFreeProxy() || buildResidentialProxy(session);
  return null;
}

/**
 * Async proxy acquisition used by the queue: for the free list (and hybrid)
 * providers it waits for the pool to warm up if it is empty; paid providers
 * are synchronous. In hybrid mode it returns a free IP when one is alive and
 * falls back to residential otherwise.
 */
export async function acquireProxy(session, { exclude = null, want = 0 } = {}) {
  if (!proxyConfigured()) return null;
  const provider = proxyProvider();
  if (provider === 'proxyma') {
    await ensureProxymaCreds();
    return buildProxymaProxy(session);
  }
  if (provider === 'list' || provider === 'hybrid') {
    try { await ensureProxyPool(want); } catch {}
    const free = pickFreeProxy(exclude);
    if (free) return free;
    if (provider !== 'hybrid') return null;
    const paid = paidProvider();
    if (paid === 'proxyma') {
      await ensureProxymaCreds();
      return buildProxymaProxy(session);
    }
    return buildResidentialProxy(session);
  }
  return buildResidentialProxy(session);
}

/** Start growing the free pool in the background for a large order. */
export function warmProxyPoolFor(quantity) {
  if (!proxyConfigured()) return;
  const provider = proxyProvider();
  if (provider !== 'list' && provider !== 'hybrid') return;
  const want = Math.min(200, Math.max(1, Number(quantity) || 0));
  ensureProxyPool(want).catch(() => {});
}

/** Tell the pool whether a job succeeded or the proxy itself failed. */
export function reportProxyResult(proxy, ok) {
  if (!proxy) return;
  const provider = proxyProvider();
  if (provider === 'list' || provider === 'hybrid') reportFreeProxyResult(proxy, ok);
}

/** Human-readable (password-free) summary for config/UI. */
export function proxySummary() {
  const provider = proxyProvider();
  const enabled = config.proxyEnabled;
  if (provider === 'decodo') {
    const d = config.decodo;
    return { configured: enabled, enabled, provider: enabled ? 'decodo' : 'none', available_provider: 'decodo', label: 'Decodo', host: d.host, port: d.port, country: d.country || 'any', session_minutes: d.duration };
  }
  if (provider === 'proxyma') {
    const p = config.proxyma;
    const cc = p.country && p.country !== 'ANY' ? p.country : 'any';
    return { configured: enabled, enabled, provider: enabled ? 'proxyma' : 'none', available_provider: 'proxyma', label: 'Proxyma', host: p.host, port: p.portStart, port_range: `${p.portStart}–${p.portEnd}`, country: cc, session_minutes: 0 };
  }
  if (provider === 'scrapeops') {
    const s = config.scrapeops;
    return { configured: enabled, enabled, provider: enabled ? 'scrapeops' : 'none', available_provider: 'scrapeops', label: 'ScrapeOps', host: s.host, port: s.port, country: s.country || 'any', session_minutes: s.duration };
  }
  if (provider === 'list' || provider === 'hybrid') {
    const st = poolStats();
    const paid = paidProvider();
    const paidLabel = paid === 'decodo' ? 'Decodo' : paid === 'proxyma' ? 'Proxyma' : paid === 'scrapeops' ? 'ScrapeOps' : '';
    const paidCfg = paid === 'decodo' ? config.decodo : paid === 'proxyma' ? config.proxyma : paid === 'scrapeops' ? config.scrapeops : null;
    return {
      configured: enabled,
      enabled,
      provider: enabled ? provider : 'none',
      available_provider: provider,
      label: provider === 'hybrid' ? `Free IPs → ${paidLabel} residential` : 'Free datacenter pool',
      host: provider === 'hybrid' && paidCfg ? paidCfg.host : 'public proxy lists',
      port: provider === 'hybrid' && paidCfg ? paidCfg.port : 0,
      country: provider === 'hybrid' && paidCfg ? (paidCfg.country || 'any') : (config.freeProxy.country || 'any'),
      session_minutes: provider === 'hybrid' && paidCfg ? paidCfg.duration : 0,
      pool_alive: st.alive,
      pool_tested: st.tested,
      pool_candidates: st.candidates,
      pool_last_refresh_at: st.last_refresh_at || null,
      fallback_residential: provider === 'hybrid' ? paid : '',
    };
  }
  return { configured: false, enabled, provider: 'none' };
}

/**
 * Apply proxy provider / credential overrides saved from Admin → Settings
 * (persisted in db.settings.proxy_settings). Empty values keep the env value.
 */
export function applyProxySettings(ps) {
  if (!ps || typeof ps !== 'object') return;
  const valid = ['auto', 'decodo', 'proxyma', 'scrapeops', 'hybrid', 'list', 'none'];
  if (typeof ps.provider === 'string' && valid.includes(ps.provider.trim().toLowerCase())) config.proxyProviderSetting = ps.provider.trim().toLowerCase();
  const setVal = (v, obj, field) => { if (typeof v === 'string' && v.trim()) obj[field] = v.trim(); };
  const prevProxyma = config.proxyma.apiKey;
  const prevCountry = config.proxyma.country;
  setVal(ps.proxyma_api_key, config.proxyma, 'apiKey');
  if (typeof ps.proxyma_country === 'string' && ps.proxyma_country.trim()) {
    const cc = ps.proxyma_country.trim().toUpperCase();
    if (cc === 'ANY' || /^[A-Z]{2}$/.test(cc)) config.proxyma.country = cc;
  }
  if (config.proxyma.apiKey !== prevProxyma || config.proxyma.country !== prevCountry) proxymaCreds = null;
  setVal(ps.scrapeops_api_key, config.scrapeops, 'apiKey');
  setVal(ps.decodo_username, config.decodo, 'username');
  setVal(ps.decodo_password, config.decodo, 'password');
}

/** Admin-safe view of proxy provider settings (keys masked — never sent raw). */
export function proxySettingsForAdmin() {
  const mask = (v) => (v ? `${String(v).slice(0, 4)}••••${String(v).slice(-2)}` : '');
  return {
    provider: config.proxyProviderSetting,
    effective: proxyProvider(),
    enabled: config.proxyEnabled,
    proxyma_api_key: mask(config.proxyma.apiKey),
    proxyma_key_set: Boolean(config.proxyma.apiKey),
    proxyma_country: config.proxyma.country || 'ANY',
    scrapeops_api_key: mask(config.scrapeops.apiKey),
    scrapeops_key_set: Boolean(config.scrapeops.apiKey),
    decodo_username: config.decodo.username || '',
    decodo_key_set: Boolean(config.decodo.username && config.decodo.password),
  };
}
