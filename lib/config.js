import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(value).toLowerCase());
}

export const config = {
  port: Number(process.env.PORT || 7860),
  headless: bool(process.env.HEADLESS, true),
  // Worker slots (browser + direct-API jobs share the pool). Can be overridden
  // live from Admin → Settings (worker_concurrency setting).
  concurrency: Math.max(1, Math.min(16, Number(process.env.WORKER_CONCURRENCY || 2))),
  // Light mode for browser workers: block images (except captcha-like), fonts
  // and media so a browser signup costs a fraction of the mobile data.
  browserLight: bool(process.env.BROWSER_LIGHT_MODE, true),
  // Fast mode for browser workers: shorter human-like typing/click delays and
  // settle waits (roughly 2× faster browser signups).
  browserFast: bool(process.env.BROWSER_FAST_MODE, true),
  // Asset cache for browser workers: JS/CSS/images are stored locally after the
  // first load and replayed from disk on later signups (any proxy IP), so each
  // signup only downloads the HTML + API calls through the proxy.
  browserCache: bool(process.env.BROWSER_CACHE, true),
  browserCacheTtlMinutes: Math.max(5, Math.min(10080, Number(process.env.BROWSER_CACHE_TTL_MINUTES || 720))),
  browserCacheMaxMb: Math.max(5, Math.min(2000, Number(process.env.BROWSER_CACHE_MAX_MB || 400))),
  dataDir: process.env.DATA_DIR || path.join(ROOT_DIR, 'data'),
  // Optional remote database (Supabase / Neon / any Postgres, or Supabase REST).
  // DATABASE_URL (or SUPABASE_DB_URL / NEON_DATABASE_URL / POSTGRES_URL) takes
  // priority over the Supabase REST pair (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY).
  databaseUrl: String(process.env.DATABASE_URL || process.env.SUPABASE_DB_URL || process.env.NEON_DATABASE_URL || process.env.POSTGRES_URL || '').trim(),
  dbTable: /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(String(process.env.DB_TABLE || '')) ? String(process.env.DB_TABLE) : 'panel_store',
  supabaseUrl: String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, ''),
  supabaseKey: String(process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY || process.env.SUPABASE_ANON_KEY || '').trim(),
  // Master switch for residential proxies. Set PROXY_ENABLED=false to run direct
  // (e.g. while a proxy account is suspended or out of bandwidth) without
  // removing the provider credentials.
  proxyEnabled: bool(process.env.PROXY_ENABLED, true),
  // "auto" (Decodo > ScrapeOps > free list), "decodo", "scrapeops", "list" (free
  // public datacenter proxies) or "none".
  proxyProviderSetting: String(process.env.PROXY_PROVIDER || 'auto').trim().toLowerCase(),
  freeProxy: {
    listUrls: String(process.env.FREE_PROXY_LIST_URL || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean),
    inline: String(process.env.FREE_PROXY_LIST || '').trim(),
    country: String(process.env.FREE_PROXY_COUNTRY || '').trim().toUpperCase(),
    maxCheck: Math.max(10, Math.min(400, Number(process.env.FREE_PROXY_MAX_CHECK || 120))),
    maxAlive: Math.max(1, Math.min(50, Number(process.env.FREE_PROXY_POOL_SIZE || 10))),
    concurrency: Math.max(2, Math.min(80, Number(process.env.FREE_PROXY_CONCURRENCY || 40))),
    timeoutMs: Math.max(1000, Math.min(15000, Number(process.env.FREE_PROXY_TIMEOUT_MS || 4000))),
    refreshMinutes: Math.max(1, Math.min(180, Number(process.env.FREE_PROXY_REFRESH_MINUTES || 10))),
  },
  decodo: {
    username: process.env.DECODO_USERNAME || '',
    password: process.env.DECODO_PASSWORD || '',
    host: process.env.DECODO_HOST || 'gate.decodo.com',
    port: Number(process.env.DECODO_PORT || 7000),
    country: process.env.DECODO_COUNTRY === undefined ? 'in' : process.env.DECODO_COUNTRY.trim(),
    duration: Math.max(1, Math.min(1440, Number(process.env.DECODO_SESSION_MINUTES || 10))),
  },
  scrapeops: {
    apiKey: process.env.SCRAPEOPS_API_KEY || '',
    host: process.env.SCRAPEOPS_HOST || 'residential-proxy.scrapeops.io',
    port: Number(process.env.SCRAPEOPS_PORT || 8181),
    country: process.env.SCRAPEOPS_COUNTRY === undefined ? 'in' : process.env.SCRAPEOPS_COUNTRY.trim(),
    duration: Math.max(1, Math.min(1440, Number(process.env.SCRAPEOPS_SESSION_MINUTES || process.env.DECODO_SESSION_MINUTES || 10))),
    mobile: bool(process.env.SCRAPEOPS_MOBILE, false),
  },
  // Proxyma (proxyma.io / proxy.proxyma.io) — API key from the cabinet
  // (Profile → API key). Credentials + gateway port are fetched once from
  // https://api.proxyma.io (api-key header) and cached; every signup gets its
  // own gateway port (10000–10999) for a fresh rotating residential IP.
  proxyma: {
    apiKey: process.env.PROXYMA_API_KEY || '',
    host: process.env.PROXYMA_HOST || 'proxy.proxyma.io',
    portStart: Math.max(1, Math.min(65535, Number(process.env.PROXYMA_PORT_START || 10000))),
    portEnd: Math.max(1, Math.min(65535, Number(process.env.PROXYMA_PORT_END || 10999))),
    // Exit country for the Proxyma residential pool: 'IN' = India-only proxy
    // list (recommended for Indian gaming sites — worldwide exits often get
    // Cloudflare 403), 'ANY' = default worldwide API_TOOLS pool.
    country: (process.env.PROXYMA_COUNTRY === undefined ? 'IN' : String(process.env.PROXYMA_COUNTRY).trim().toUpperCase() || 'ANY'),
    listName: String(process.env.PROXYMA_LIST_NAME || '').trim(),
  },
  twoCaptchaKey: process.env.TWOCAPTCHA_API_KEY || '',
  maxQuantity: Math.max(1, Math.min(200, Number(process.env.MAX_QUANTITY || 100))),
  diskSaveDebounceMs: Math.max(50, Math.min(5000, Number(process.env.DISK_SAVE_DEBOUNCE_MS || 250))),
  remoteSaveDebounceMs: Math.max(100, Math.min(10000, Number(process.env.REMOTE_SAVE_DEBOUNCE_MS || 350))),
  shotsMaxFiles: Math.max(10, Math.min(5000, Number(process.env.SHOTS_MAX_FILES || 200))),
  shotsMaxAgeHours: Math.max(1, Math.min(2160, Number(process.env.SHOTS_MAX_AGE_HOURS || 72))),
  demoRateLimitMax: Math.max(1, Math.min(1000, Number(process.env.DEMO_RATE_LIMIT_MAX || 15))),
  demoRateLimitWindowMs: Math.max(1000, Math.min(600000, Number(process.env.DEMO_RATE_LIMIT_WINDOW_MS || 60000))),
  authRateLimitMax: Math.max(5, Math.min(1000, Number(process.env.AUTH_RATE_LIMIT_MAX || 60))),
  authRateLimitWindowMs: Math.max(1000, Math.min(600000, Number(process.env.AUTH_RATE_LIMIT_WINDOW_MS || 60000))),
  adminUsername: (process.env.ADMIN_USERNAME || 'admin').trim().toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || 'admin123',
};

/**
 * Which proxy provider is active: "decodo" | "proxyma" | "scrapeops" | "list"
 * (free public datacenter pool) | "hybrid" (free datacenter pool first, paid
 * residential as fallback) | "none". PROXY_PROVIDER (or the admin panel
 * setting) forces one; "auto" (default) picks Decodo, then Proxyma, then
 * ScrapeOps, then the free list.
 */
export function proxyProvider() {
  const setting = config.proxyProviderSetting;
  const hasDecodo = Boolean(config.decodo.username && config.decodo.password);
  const hasProxyma = Boolean(config.proxyma.apiKey);
  const hasScrapeops = Boolean(config.scrapeops.apiKey);
  if (setting === 'none' || setting === 'off' || setting === 'false') return 'none';
  if (setting === 'list' || setting === 'free' || setting === 'datacenter') return 'list';
  if (setting === 'hybrid' || setting === 'mixed' || setting === 'list+scrapeops' || setting === 'hybrid-list') {
    return (hasDecodo || hasProxyma || hasScrapeops) ? 'hybrid' : 'list';
  }
  if (setting === 'decodo') return hasDecodo ? 'decodo' : 'none';
  if (setting === 'proxyma') return hasProxyma ? 'proxyma' : 'none';
  if (setting === 'scrapeops') return hasScrapeops ? 'scrapeops' : 'none';
  if (hasDecodo) return 'decodo';
  if (hasProxyma) return 'proxyma';
  if (hasScrapeops) return 'scrapeops';
  return 'list';
}

export function proxyConfigured() {
  return config.proxyEnabled && proxyProvider() !== 'none';
}

export function resolveLocalUrl(url) {
  if (!url) return url;
  if (url.startsWith('/')) return `http://127.0.0.1:${config.port}${url}`;
  return url;
}
