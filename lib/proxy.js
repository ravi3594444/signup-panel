import { config, proxyConfigured, proxyProvider } from './config.js';
import { ensureProxyPool, pickFreeProxy, poolStats, reportFreeProxyResult } from './proxyPool.js';

/**
 * Residential proxy builders. Two providers are supported, both with sticky
 * sessions so that "different IP per signup" = a fresh session id per signup and
 * "same IP for all" = one shared session id for the whole order.
 *
 *  Decodo (gate.decodo.com:7000) — username grammar:
 *    user-<base>-country-<cc>-session-<id>-sessionduration-<minutes>
 *
 *  ScrapeOps Residential Proxy Aggregator (residential-proxy.scrapeops.io:8181) —
 *    password = API key; advanced options are appended to the username with dots:
 *    scrapeops.country=<cc>.sticky_session=<0-10000>.session_timeout=<minutes>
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

/** ScrapeOps sticky_session accepts an integer 0–10000; map our string session id onto it. */
function scrapeopsSessionNumber(session) {
  let h = 2166136261;
  for (let i = 0; i < session.length; i++) {
    h ^= session.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) + 1;
}

export function buildProxy(session) {
  if (!proxyConfigured()) return null;
  const provider = proxyProvider();
  if (provider === 'decodo') {
    const d = config.decodo;
    let user = d.username.trim();
    if (!user.startsWith('user-')) user = `user-${user}`;
    let username = user;
    if (d.country) username += `-country-${d.country}`;
    if (session) username += `-session-${session}`;
    username += `-sessionduration-${d.duration}`;
    return { server: `http://${d.host}:${d.port}`, username, password: d.password };
  }
  if (provider === 'scrapeops') {
    const s = config.scrapeops;
    let username = 'scrapeops';
    if (s.country) username += `.country=${s.country}`;
    if (session) username += `.sticky_session=${scrapeopsSessionNumber(session)}.session_timeout=${s.duration}`;
    if (s.mobile) username += '.mobile=true';
    return { server: `http://${s.host}:${s.port}`, username, password: s.apiKey };
  }
  if (provider === 'list') return pickFreeProxy();
  return null;
}

/**
 * Async proxy acquisition used by the queue: for the free list provider it
 * waits for the pool to warm up if it is empty; paid providers are synchronous.
 */
export async function acquireProxy(session, { exclude = null, want = 0 } = {}) {
  if (!proxyConfigured()) return null;
  if (proxyProvider() === 'list') {
    try { await ensureProxyPool(want); } catch {}
    return pickFreeProxy(exclude);
  }
  return buildProxy(session);
}

/** Start growing the free pool in the background for a large order. */
export function warmProxyPoolFor(quantity) {
  if (!proxyConfigured() || proxyProvider() !== 'list') return;
  const want = Math.min(200, Math.max(1, Number(quantity) || 0));
  ensureProxyPool(want).catch(() => {});
}

/** Tell the pool whether a job succeeded or the proxy itself failed. */
export function reportProxyResult(proxy, ok) {
  if (!proxy) return;
  if (proxyProvider() === 'list') reportFreeProxyResult(proxy, ok);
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
  if (provider === 'list') {
    const st = poolStats();
    return {
      configured: enabled,
      enabled,
      provider: enabled ? 'list' : 'none',
      available_provider: 'list',
      label: 'Free datacenter pool',
      host: 'public proxy lists',
      port: 0,
      country: config.freeProxy.country || 'any',
      session_minutes: 0,
      pool_alive: st.alive,
      pool_tested: st.tested,
      pool_candidates: st.candidates,
      pool_last_refresh_at: st.last_refresh_at || null,
    };
  }
  return { configured: false, enabled, provider: 'none' };
}
