/**
 * End-to-end smoke test. Spawns the server on port 7899 with an isolated DATA_DIR,
 * then exercises auth, wallet, orders (demo browser worker + failure/refund),
 * deposits, gift codes, admin endpoints and TXT download.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 7899;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = path.join(os.tmpdir(), `signup-panel-smoke-${Date.now()}`);
const ADMIN_PASSWORD = 'smoke-admin-pass';
const LIVE_13L = process.env.LIVE_13L === '1';
// Live 13L orders go through the residential proxy unless SMOKE_PROXY=0.
const USE_PROXY = LIVE_13L && process.env.SMOKE_PROXY !== '0';
const EXPECT_PROXY = USE_PROXY && Boolean((process.env.SCRAPEOPS_API_KEY || '').trim() || ((process.env.DECODO_USERNAME || '').trim() && (process.env.DECODO_PASSWORD || '').trim()));

let failures = 0;
function check(cond, label, extra = '') {
  if (cond) console.log(`  ok   ${label}`);
  else { failures++; console.log(`  FAIL ${label} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeClient() {
  let cookie = '';
  return {
    async req(method, url, body) {
      const res = await fetch(BASE + url, {
        method,
        headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        const m = setCookie.match(/sp_session=([^;]*)/);
        if (m) cookie = m[1] ? `sp_session=${m[1]}` : '';
      }
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: res.status, json, text };
    },
    get(url) { return this.req('GET', url); },
    post(url, body = {}) { return this.req('POST', url, body); },
    put(url, body = {}) { return this.req('PUT', url, body); },
    del(url) { return this.req('DELETE', url); },
  };
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await sleep(1000);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const server = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(PORT),
    DATA_DIR,
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD,
    WORKER_CONCURRENCY: '2',
    MAX_QUANTITY: '10',
    HEADLESS: 'true',
    DECODO_USERNAME: '',
    DECODO_PASSWORD: '',
    PROXY_ENABLED: USE_PROXY ? 'true' : 'false',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });

async function cleanup() {
  try { server.kill(); } catch {}
  await sleep(400);
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
}

try {
  // wait for health
  const anon = makeClient();
  await waitFor(async () => {
    try { const r = await anon.get('/api/health'); return r.status === 200; } catch { return false; }
  }, 20000, 'server health');

  console.log('— config & auth');
  const cfg = await anon.get('/api/config');
  check(cfg.status === 200 && cfg.json.registrations_open === true, 'public config');
  check(cfg.json.proxy.configured === EXPECT_PROXY, `proxy reported as ${EXPECT_PROXY ? 'configured' : 'not configured'}`);

  const admin = makeClient();
  let r = await admin.post('/api/auth/login', { username: 'admin', password: ADMIN_PASSWORD });
  check(r.status === 200 && r.json.user.role === 'admin', 'admin bootstrap login', JSON.stringify(r.json));

  const bob = makeClient();
  r = await bob.post('/api/auth/register', { username: 'bob', password: 'bobpass1' });
  check(r.status === 201 && r.json.user.balance_paise === 1000, 'register bob + Rs 10 welcome bonus', JSON.stringify(r.json));
  const bobCode = r.json.user.referral_code;

  const alice = makeClient();
  r = await alice.post('/api/auth/register', { username: 'alice', password: 'alicepass1', referral_code: bobCode });
  check(r.status === 201 && r.json.user.balance_paise === 1000, 'register alice (referred)');
  const aliceId = r.json.user.id;
  r = await bob.get('/api/auth/me');
  check(r.json.user.balance_paise === 1500, 'referrer bob got Rs 5 referral bonus', JSON.stringify(r.json.user));
  r = await anon.post('/api/auth/register', { username: 'alice', password: 'whatever1' });
  check(r.status === 409, 'duplicate username rejected');
  r = await anon.get('/api/orders');
  check(r.status === 401, 'orders require auth');

  console.log('— admin credit + games');
  r = await admin.post(`/api/admin/users/${aliceId}/credit`, { amount_paise: 5000, note: 'smoke top-up' });
  check(r.status === 200 && r.json.user.balance_paise === 6000, 'admin credit +Rs 50', JSON.stringify(r.json));
  r = await alice.get('/api/games');
  check(r.status === 200 && r.json.games.some((g) => g.id === 'demo') && r.json.games.some((g) => g.id === '13l'), 'games list includes demo & 13l');

  console.log('— order #1: demo site success (browser worker + slider)');
  r = await alice.post('/api/orders', { game_id: 'demo', invite_code: '', ip_mode: 'different', speed: 'fast', quantity: 1, idempotency_key: 'smoke-1' });
  check(r.status === 201, 'order created', r.text.slice(0, 200));
  const order1 = r.json.order;
  check(order1.total_paise === 100, 'order charged Rs 1.00');
  r = await alice.get('/api/auth/me');
  check(r.json.user.balance_paise === 5900, 'balance debited to Rs 59.00', String(r.json.user.balance_paise));
  // idempotency replay
  r = await alice.post('/api/orders', { game_id: 'demo', invite_code: '', ip_mode: 'different', speed: 'fast', quantity: 1, idempotency_key: 'smoke-1' });
  check(r.status === 200 && r.json.order.id === order1.id, 'idempotency key returns same order');

  const final1 = await waitFor(async () => {
    const o = await alice.get(`/api/orders/${order1.id}`);
    return ['completed', 'failed', 'cancelled'].includes(o.json.order.status) ? o.json.order : null;
  }, 90000, 'order #1');
  check(final1.status === 'completed' && final1.summary.success === 1, 'demo signup succeeded', JSON.stringify(final1.results));
  const res1 = final1.results[0] || {};
  check(/^\d{10}$/.test(res1.phone || ''), '10-digit phone generated');
  check((res1.password || '').length >= 8, 'random password generated');
  check(res1.status === 'success' && res1.invite_code === 'DEMO123', 'invite default DEMO123 used');
  check(final1.refunded_paise === 0, 'no refund on success');
  r = await alice.get('/api/orders/' + order1.id + '/download');
  check(r.status === 200 && r.text.includes(res1.phone) && r.text.includes('REGISTRATION RESULTS'), 'TXT download contains result');

  console.log('— order #2: wrong invite code -> failed + refund');
  r = await alice.post('/api/orders', { game_id: 'demo', invite_code: 'WRONG1', ip_mode: 'different', speed: 'fast', quantity: 2 });
  check(r.status === 201, 'order created');
  const order2 = r.json.order;
  check(order2.total_paise === 200, 'charged Rs 2.00');
  const final2 = await waitFor(async () => {
    const o = await alice.get(`/api/orders/${order2.id}`);
    return ['completed', 'failed', 'cancelled'].includes(o.json.order.status) ? o.json.order : null;
  }, 120000, 'order #2');
  check(final2.status === 'failed' && final2.summary.failed === 2, 'both failed', JSON.stringify(final2.summary));
  check(final2.refunded_paise === 200, 'Rs 2.00 refunded', String(final2.refunded_paise));
  r = await alice.get('/api/auth/me');
  check(r.json.user.balance_paise === 5900, 'balance back to Rs 59.00 after refund', String(r.json.user.balance_paise));

  console.log('— wallet deposit + gift code');
  r = await alice.post('/api/wallet/deposit', { amount_paise: 2000, method: 'upi', reference: 'UTR123456789' });
  check(r.status === 201 && r.json.deposit.status === 'pending', 'deposit request created');
  const depId = r.json.deposit.id;
  r = await admin.post(`/api/admin/deposits/${depId}/approve`, {});
  check(r.status === 200 && r.json.deposit.status === 'approved', 'admin approved deposit');
  r = await alice.get('/api/auth/me');
  check(r.json.user.balance_paise === 7900, 'balance +Rs 20 after deposit approval', String(r.json.user.balance_paise));

  r = await admin.post('/api/admin/gift-codes', { amount_paise: 250, max_claims: 1, code: 'SMOKE25' });
  check(r.status === 201 && r.json.gift_code.code === 'SMOKE25', 'gift code created');
  r = await alice.post('/api/gift/redeem', { code: 'smoke25' });
  check(r.status === 200 && r.json.balance_paise === 8150, 'gift redeemed +Rs 2.50', JSON.stringify(r.json));
  r = await bob.post('/api/gift/redeem', { code: 'SMOKE25' });
  check(r.status === 400, 'gift code claim limit enforced');

  console.log('— admin CRUD + stats');
  r = await admin.post('/api/admin/games', { name: 'Temp Site', url: 'example.org', category: 'Test', adapter: 'browser', price_different_paise: 150, price_same_paise: 100, invite_required: false, notes: 'temp' });
  check(r.status === 201 && r.json.game.domain === 'example.org', 'admin creates game (domain derived)', r.text.slice(0, 200));
  const tmpId = r.json.game.id;
  r = await admin.put(`/api/admin/games/${tmpId}`, { price_different_paise: 175, enabled: false });
  check(r.status === 200 && r.json.game.price_different_paise === 175 && r.json.game.enabled === false, 'admin updates game');
  r = await alice.get('/api/games');
  check(!r.json.games.some((g) => g.id === tmpId), 'disabled game hidden from users');
  r = await admin.del(`/api/admin/games/${tmpId}`);
  check(r.status === 200, 'admin deletes custom game');
  r = await admin.del('/api/admin/games/demo');
  check(r.status === 400, 'built-in game cannot be deleted');
  r = await admin.get('/api/admin/stats');
  check(r.status === 200 && r.json.signups_success >= 1 && r.json.users === 3, 'admin stats', JSON.stringify({ users: r.json.users, success: r.json.signups_success }));
  r = await admin.get('/api/orders?all=1');
  check(r.status === 200 && r.json.orders.length === 2, 'admin sees all orders');
  r = await bob.get('/api/orders?all=1');
  check(r.status === 200 && r.json.orders.length === 0, 'non-admin all=1 still scoped to own orders');
  r = await bob.get(`/api/orders/${order1.id}`);
  check(r.status === 404, 'other user cannot view order');
  r = await admin.get('/api/admin/transactions');
  check(r.status === 200 && r.json.transactions.length >= 6, 'transactions ledger populated');

  console.log('— settings');
  r = await admin.put('/api/admin/settings', { signup_bonus_paise: 300, registrations_open: false });
  check(r.status === 200 && r.json.settings.registrations_open === false, 'settings updated');
  r = await anon.post('/api/auth/register', { username: 'carol', password: 'carolpass1' });
  check(r.status === 403, 'registrations closed enforced');
  await admin.put('/api/admin/settings', { registrations_open: true });

  if (LIVE_13L) {
    console.log('— live 13L direct adapter order');
    r = await admin.post(`/api/admin/users/${aliceId}/credit`, { amount_paise: 1000, note: 'live 13l test' });
    r = await alice.post('/api/orders', { game_id: '13l', invite_code: '123456', ip_mode: 'different', speed: 'fast', quantity: 1 });
    check(r.status === 201, '13l order created', r.text.slice(0, 200));
    const o3 = r.json.order;
    const final3 = await waitFor(async () => {
      const o = await alice.get(`/api/orders/${o3.id}`);
      return ['completed', 'failed', 'cancelled'].includes(o.json.order.status) ? o.json.order : null;
    }, 180000, 'order #3 (13l)');
    console.log('  13l result:', JSON.stringify(final3.results));
    check(final3.summary.success === 1, '13L direct registration succeeded', JSON.stringify(final3.results));
    if (final3.summary.success !== 1) console.log('  13l logs:', final3.logs.map((l) => l.msg).join('\n  '));
  }

  console.log(failures === 0 ? '\nALL SMOKE CHECKS PASSED' : `\n${failures} SMOKE CHECK(S) FAILED`);
} catch (err) {
  failures++;
  console.error('\nSMOKE TEST ERROR:', err.message);
  console.error('--- server log tail ---\n' + serverLog.slice(-3000));
} finally {
  await cleanup();
}
process.exit(failures ? 1 : 0);
