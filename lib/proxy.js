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

function paidProvider() {
  if (config.decodo.username && config.decodo.password) return 'decodo';
  if (config.scrapeops.apiKey) return 'scrapeops';
  return 'none';
}

/** Build a Decodo or ScrapeOps residential proxy (sticky session per `session`). */
export function buildResidentialProxy(session) {
  const paid = paidProvider();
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
  if (provider === 'decodo' || provider === 'scrapeops') return buildResidentialProxy(session);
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
  if (provider === 'list' || provider === 'hybrid') {
    try { await ensureProxyPool(want); } catch {}
    const free = pickFreeProxy(exclude);
    if (free) return free;
    return provider === 'hybrid' ? buildResidentialProxy(session) : null;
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
  if (provider === 'scrapeops') {
    const s = config.scrapeops;
    return { configured: enabled, enabled, provider: enabled ? 'scrapeops' : 'none', available_provider: 'scrapeops', label: 'ScrapeOps', host: s.host, port: s.port, country: s.country || 'any', session_minutes: s.duration };
  }
  if (provider === 'list' || provider === 'hybrid') {
    const st = poolStats();
    const paid = paidProvider();
    const paidLabel = paid === 'decodo' ? 'Decodo' : paid === 'scrapeops' ? 'ScrapeOps' : '';
    const paidCfg = paid === 'decodo' ? config.decodo : paid === 'scrapeops' ? config.scrapeops : null;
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
