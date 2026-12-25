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
  concurrency: Math.max(1, Math.min(6, Number(process.env.WORKER_CONCURRENCY || 2))),
  dataDir: process.env.DATA_DIR || path.join(ROOT_DIR, 'data'),
  // Master switch for residential proxies. Set PROXY_ENABLED=false to run direct
  // (e.g. while a proxy account is suspended or out of bandwidth) without
  // removing the provider credentials.
  proxyEnabled: bool(process.env.PROXY_ENABLED, true),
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
  twoCaptchaKey: process.env.TWOCAPTCHA_API_KEY || '',
  maxQuantity: Math.max(1, Math.min(200, Number(process.env.MAX_QUANTITY || 100))),
  adminUsername: (process.env.ADMIN_USERNAME || 'admin').trim().toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || 'admin123',
};

/** Which residential proxy provider is active: "decodo" | "scrapeops" | "none" (Decodo wins if both are set). */
export function proxyProvider() {
  if (config.decodo.username && config.decodo.password) return 'decodo';
  if (config.scrapeops.apiKey) return 'scrapeops';
  return 'none';
}

export function proxyConfigured() {
  return config.proxyEnabled && proxyProvider() !== 'none';
}

export function resolveLocalUrl(url) {
  if (!url) return url;
  if (url.startsWith('/')) return `http://127.0.0.1:${config.port}${url}`;
  return url;
}
