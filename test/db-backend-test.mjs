// Verifies remote DB persistence (Supabase REST mock) + graceful fallback for a bad Postgres URL.
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 7897;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (cond, label, extra = '') => { if (cond) console.log('  ok  ', label); else { fails++; console.log('  FAIL', label, extra); } };

// ---- mock PostgREST (Supabase REST) server ----
let row = null;
let lastKey = '';
const mock = http.createServer((req, res) => {
  lastKey = req.headers.apikey || '';
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.method === 'GET' && req.url.startsWith('/rest/v1/panel_store')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(row ? [row] : []));
    } else if (req.method === 'POST' && req.url.startsWith('/rest/v1/panel_store')) {
      try { const j = JSON.parse(body); row = { id: j.id, data: j.data, updated_at: j.updated_at }; res.writeHead(201); res.end(''); }
      catch { res.writeHead(400); res.end('bad'); }
    } else { res.writeHead(404); res.end('nf'); }
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockUrl = `http://127.0.0.1:${mock.address().port}`;

async function withServer(env, fn) {
  const dataDir = path.join(os.tmpdir(), `signup-panel-dbtest-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const proc = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'dbpass', PROXY_ENABLED: 'false', PROXY_PROVIDER: 'none', DECODO_USERNAME: '', DECODO_PASSWORD: '', SCRAPEOPS_API_KEY: '', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  try {
    for (let i = 0; i < 60; i++) { await sleep(250); try { if ((await fetch(BASE + '/api/health')).ok) break; } catch {} }
    await fn(log);
  } finally {
    proc.kill();
    await sleep(450);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
}
function client() {
  let cookie = '';
  return {
    async req(method, url, body) {
      const r = await fetch(BASE + url, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const sc = r.headers.get('set-cookie');
      if (sc) { const m = sc.match(/sp_session=([^;]*)/); if (m) cookie = m[1] ? `sp_session=${m[1]}` : ''; }
      const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
      return { status: r.status, json: j, text: t };
    },
    get(u) { return this.req('GET', u); }, post(u, b = {}) { return this.req('POST', u, b); },
  };
}

console.log('— Supabase REST mock persistence');
const supaEnv = { SUPABASE_URL: mockUrl, SUPABASE_SERVICE_ROLE_KEY: 'test-key' };
await withServer(supaEnv, async (log) => {
  const c = client();
  const r = await c.post('/api/auth/register', { username: 'dbtester', password: 'dbtest123' });
  check(r.status === 201, 'register on mock-remote server', r.text.slice(0, 120));
  await sleep(900);
  check(lastKey === 'test-key', 'sent apikey to Supabase REST');
  check(Boolean(row && row.data.users.some((u) => u.username === 'dbtester')), 'user persisted to remote DB (row received)', JSON.stringify(row ? row.data.users.map((u) => u.username) : null));
  const admin = client();
  await admin.post('/api/auth/login', { username: 'admin', password: 'dbpass' });
  const st = await admin.get('/api/admin/settings');
  check(st.json?.integrations?.database?.backend === 'supabase' && st.json?.integrations?.database?.configured === true, 'admin integrations reports database supabase connected', JSON.stringify(st.json?.integrations?.database));
});
console.log('— restart with empty local data dir → data restored from remote DB');
await withServer(supaEnv, async (log) => {
  const c = client();
  const r = await c.post('/api/auth/login', { username: 'dbtester', password: 'dbtest123' });
  check(r.status === 200 && r.json?.user?.username === 'dbtester', 'login works after restart using remote DB', r.text.slice(0, 120));
  check(/loaded DB from remote database/.test(log), 'server logged remote DB load');
});
console.log('— bad Postgres URL falls back to local file');
await withServer({ DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x?sslmode=disable' }, async (log) => {
  const admin = client();
  const login = await admin.post('/api/auth/login', { username: 'admin', password: 'dbpass' });
  check(login.status === 200, 'server boots with invalid Postgres URL (falls back to file)');
  const st = await admin.get('/api/admin/settings');
  check(st.json?.integrations?.database?.configured === false && st.json?.integrations?.database?.backend === 'file', 'integrations reports local file fallback', JSON.stringify(st.json?.integrations?.database));
});
mock.close();
console.log(fails ? `\n${fails} DB BACKEND CHECK(S) FAILED` : '\nALL DB BACKEND CHECKS PASSED');
process.exit(fails ? 1 : 0);
