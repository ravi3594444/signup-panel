/**
 * Isolated verification for non-bot app/infra optimizations:
 * - Compact async db.json writes + session & shot pruning
 * - Brotli & gzip response compression + ETag 304 Not Modified
 * - Static Cache-Control headers (no-cache for HTML, max-age for JS/assets)
 * - SSE /api/orders/:id/stream delivery & clean close
 * - /demo defensive sliding-window rate limiter + telemetry (no passwords)
 * - Extended /api/health and admin integrations.storage stats
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 7896;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = path.join(os.tmpdir(), `signup-panel-perf-${Date.now()}`);
const SHOTS_DIR = path.join(DATA_DIR, 'shots');
const ADMIN_PASSWORD = 'perf-admin-pass';

let failures = 0;
function check(cond, label, extra = '') {
  if (cond) console.log(`  ok   ${label}`);
  else { failures++; console.log(`  FAIL ${label} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rawGet(urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port: PORT, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
  });
}

// Pre-seed db.json with one expired session and 4 old shots to verify boot pruning.
fs.mkdirSync(SHOTS_DIR, { recursive: true });
const seedDb = {
  users: [],
  sessions: [
    { token: 'expired-tok-1', user_id: 'nobody', created_at: '2020-01-01T00:00:00.000Z', expires_at: '2020-01-02T00:00:00.000Z' },
  ],
  games: [],
  orders: [],
  transactions: [],
  deposits: [],
  gift_codes: [],
  settings: {},
};
fs.writeFileSync(path.join(DATA_DIR, 'db.json'), JSON.stringify(seedDb, null, 2));
for (let i = 1; i <= 12; i++) {
  const f = path.join(SHOTS_DIR, `shot-${i}.png`);
  fs.writeFileSync(f, Buffer.from(`png-${i}`));
  const t = new Date(Date.now() - (13 - i) * 1000);
  fs.utimesSync(f, t, t);
}

const server = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    DATA_DIR,
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD,
    PROXY_ENABLED: 'false',
    PROXY_PROVIDER: 'none',
    SHOTS_MAX_FILES: '10',
    DEMO_RATE_LIMIT_MAX: '3',
    DEMO_RATE_LIMIT_WINDOW_MS: '60000',
    WORKER_CONCURRENCY: '2',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });

async function cleanup() {
  try { server.kill(); } catch {}
  await sleep(350);
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
}

try {
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    try { if ((await fetch(BASE + '/api/health')).ok) break; } catch {}
  }

  console.log('— health & persistence hygiene');
  const health = await (await fetch(BASE + '/api/health')).json();
  check(health.ok === true && typeof health.memory_rss_mb === 'number' && health.db_backend === 'file' && health.db_bytes > 0, 'extended /api/health payload', JSON.stringify(health));

  await sleep(500);
  const rawDb = fs.readFileSync(path.join(DATA_DIR, 'db.json'), 'utf8');
  check(!rawDb.includes('\n  '), 'db.json saved compact (no pretty indentation)');
  const parsedDb = JSON.parse(rawDb);
  check(!parsedDb.sessions.some((s) => s.token === 'expired-tok-1'), 'expired session pruned on boot', JSON.stringify(parsedDb.sessions));
  const remainingShots = fs.readdirSync(SHOTS_DIR).filter((f) => f.endsWith('.png'));
  check(remainingShots.length === 10, 'old shots pruned to SHOTS_MAX_FILES=10', JSON.stringify(remainingShots));

  console.log('— compression, ETag 304 & static cache headers');
  const appBr = await rawGet('/app.js', { 'accept-encoding': 'br' });
  const appBrRaw = appBr.headers['content-encoding'] === 'br' ? zlib.brotliDecompressSync(appBr.body) : appBr.body;
  check(appBr.status === 200 && appBr.headers['content-encoding'] === 'br', 'brotli compression on /app.js', String(appBr.headers['content-encoding']));
  check(appBr.body.length < appBrRaw.length * 0.5, 'brotli reduced /app.js by >50%', `${appBr.body.length} vs ${appBrRaw.length}`);
  check(/max-age=3600/i.test(String(appBr.headers['cache-control'] || '')), 'Cache-Control max-age=3600 on /app.js', String(appBr.headers['cache-control']));

  const appGzip = await rawGet('/app.js', { 'accept-encoding': 'gzip' });
  check(appGzip.status === 200 && appGzip.headers['content-encoding'] === 'gzip', 'gzip compression on /app.js', String(appGzip.headers['content-encoding']));
  const etag = appGzip.headers.etag;
  const app304 = await rawGet('/app.js', { 'accept-encoding': 'gzip', 'if-none-match': etag });
  check(app304.status === 304 && app304.body.length === 0, 'If-None-Match returns 304 Not Modified on /app.js', `status=${app304.status}`);

  const htmlRes = await rawGet('/', { 'accept-encoding': 'gzip' });
  check(htmlRes.status === 200 && htmlRes.headers['cache-control'] === 'no-cache', 'index.html uses Cache-Control: no-cache (preserves bfcache)', String(htmlRes.headers['cache-control']));

  const assetRes = await rawGet('/assets/wallet-friend.webp');
  check(assetRes.status === 200 && /max-age=604800/i.test(String(assetRes.headers['cache-control'] || '')), '/assets has 7-day Cache-Control', String(assetRes.headers['cache-control']));

  console.log('— auth, API compression, admin storage stats & SSE');
  let cookie = '';
  const loginRes = await fetch(BASE + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }),
  });
  const sc = loginRes.headers.get('set-cookie') || '';
  const m = sc.match(/sp_session=([^;]+)/);
  if (m) cookie = `sp_session=${m[1]}`;
  check(loginRes.status === 200 && Boolean(cookie), 'admin login succeeded');

  const gamesGzip = await rawGet('/api/games', { cookie, 'accept-encoding': 'gzip' });
  check(gamesGzip.status === 200 && gamesGzip.headers['content-encoding'] === 'gzip', 'gzip compression on /api/games', String(gamesGzip.headers['content-encoding']));
  const games304 = await rawGet('/api/games', { cookie, 'accept-encoding': 'gzip', 'if-none-match': gamesGzip.headers.etag });
  check(games304.status === 304, 'If-None-Match returns 304 on /api/games', `status=${games304.status}`);

  const settingsRes = await (await fetch(BASE + '/api/admin/settings', { headers: { cookie } })).json();
  check(settingsRes?.integrations?.storage?.shots_pruned === 2, 'admin integrations.storage reports pruned shots', JSON.stringify(settingsRes?.integrations?.storage));

  // Create a demo order and verify SSE stream pushes event: order
  await fetch(BASE + '/api/admin/users/' + (await (await fetch(BASE + '/api/auth/me', { headers: { cookie } })).json()).user.id + '/credit', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ amount_paise: 500, note: 'sse test' }),
  });
  const orderRes = await (await fetch(BASE + '/api/orders', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ game_id: 'demo', invite_code: 'DEMO123', ip_mode: 'same', speed: 'fast', quantity: 1 }),
  })).json();
  const oid = orderRes?.order?.id;
  check(Boolean(oid), 'created order for SSE check');

  const sseOk = await new Promise((resolve) => {
    let buf = '';
    const req = http.get({
      hostname: '127.0.0.1',
      port: PORT,
      path: `/api/orders/${oid}/stream`,
      headers: { cookie, accept: 'text/event-stream' },
    }, (res) => {
      const ct = String(res.headers['content-type'] || '');
      const enc = res.headers['content-encoding'] || '';
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('event: order') && buf.includes(oid)) {
          req.destroy();
          resolve({ ok: true, ct, enc });
        }
      });
    });
    setTimeout(() => { req.destroy(); resolve({ ok: false, buf: buf.slice(0, 200) }); }, 5000);
  });
  check(sseOk.ok && sseOk.ct.includes('text/event-stream') && !sseOk.enc, 'SSE /api/orders/:id/stream delivers uncompressed event: order', JSON.stringify(sseOk));
  await fetch(BASE + `/api/orders/${oid}/cancel`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });

  console.log('— /demo defensive rate limiter & telemetry');
  const postDemo = (body) => fetch(BASE + '/demo/api/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'curl/8.0' },
    body: JSON.stringify(body),
  });
  const r1 = await postDemo({ phone: '9876543210', password: 'SecretPass1', invite: 'BAD1' });
  const r2 = await postDemo({ phone: '9876543211', password: 'SecretPass2', invite: 'BAD2' });
  const r3 = await postDemo({ phone: '9876543212', password: 'SecretPass3', invite: 'DEMO123' });
  const r4 = await postDemo({ phone: '9876543213', password: 'SecretPass4', invite: 'DEMO123' });
  check(r1.status === 200 && r2.status === 200 && r3.status === 200, 'first 3 /demo attempts allowed under limit=3');
  check(r4.status === 429 && Number(r4.headers.get('retry-after')) >= 1, '4th /demo attempt rate limited with 429 + Retry-After', `status=${r4.status} ra=${r4.headers.get('retry-after')}`);
  const telRaw = await (await fetch(BASE + '/demo/api/telemetry')).text();
  const tel = JSON.parse(telRaw);
  check(tel.totals.rate_limited === 1 && tel.totals.invalid_invite === 2 && tel.totals.success === 1, 'telemetry counts outcomes accurately', JSON.stringify(tel.totals));
  check(tel.signals.repeated_invalid_invite >= 1 && tel.signals.headless_ua_hint >= 1, 'telemetry captures defensive anomaly signals', JSON.stringify(tel.signals));
  check(!telRaw.includes('SecretPass'), 'telemetry does not store or leak passwords');

  const resetRes = await (await fetch(BASE + '/demo/api/reset', { method: 'POST' })).json();
  check(resetRes.ok === true, '/demo/api/reset clears lab state');

  console.log(failures === 0 ? '\nALL PERF CHECKS PASSED' : `\n${failures} PERF CHECK(S) FAILED`);
} catch (err) {
  failures++;
  console.error('PERF CHECK ERROR:', err.message);
  console.error('--- server log tail ---\n' + serverLog.slice(-2000));
} finally {
  await cleanup();
}
process.exit(failures ? 1 : 0);
