import path from 'node:path';
import express from 'express';
import { config, ROOT_DIR, proxyConfigured, proxyProvider } from './lib/config.js';
import {
  db, loadDB, saveDB, flushDB, shotsDirPath, defaultSettings,
  getOrdersRevision, getUserById, getUserByLogin, getUserByReferralCode,
  getReferredUsers, addUserToDB, getGameById, addGameToDB, removeGameFromDB,
  getGiftCodeByCode, addGiftCodeToDB, removeGiftCodeFromDB,
  getDepositById, addDepositToDB, getUserDeposits, getUserTransactions,
  storeStats,
} from './lib/store.js';
import {
  compressionMiddleware, compressionStats, securityHeadersMiddleware, createRateLimiter,
} from './lib/httpPerf.js';
import { dbBackendInfo } from './lib/dbBackend.js';
import { cacheInfo } from './lib/browserCache.js';
import { hashPasswordAsync, verifyPasswordAsync, newId, randomCode } from './lib/password.js';
import {
  attachUser, requireAuth, requireAdmin, createSession, destroySession, publicUser,
} from './lib/auth.js';
import { adjustBalance, publicTx } from './lib/wallet.js';
import { acquireProxy, reportProxyResult, newSessionId, proxySummary, applyProxySettings, proxySettingsForAdmin } from './lib/proxy.js';
import { startProxyPoolKeeper } from './lib/proxyPool.js';
import { request as pwRequest } from 'playwright';
import {
  createOrder, cancelOrder, getOrder, listOrders, recoverInterruptedOrders, setConcurrency, queueStats,
} from './lib/queue.js';
import { registerDemoRoutes } from './lib/demo.js';
import { closeBrowser } from './lib/browser.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.set('etag', 'weak');
app.use(securityHeadersMiddleware());
app.use(express.json({ limit: '2mb' }));
app.use(compressionMiddleware({ threshold: 1024 }));
app.use(attachUser);

const authLimiter = createRateLimiter({
  windowMs: config.authRateLimitWindowMs,
  max: config.authRateLimitMax,
  message: 'Too many authentication attempts. Please try again shortly.',
});

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const nowIso = () => new Date().toISOString();

function parseAmount(value, { min = 0, max = 100_000_000 } = {}) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function normalizeUrl(raw, { allowRelative = false } = {}) {
  let url = String(raw || '').trim();
  if (!url) return { error: 'URL is required' };
  if (allowRelative && url.startsWith('/')) return { url };
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  try {
    const u = new URL(url);
    if (!['http:', 'https:'].includes(u.protocol)) return { error: 'URL must start with http(s)://' };
    return { url: u.toString() };
  } catch {
    return { error: 'URL is not valid' };
  }
}

let cachedGameCountsRev = -1;
let cachedGameCountsMap = new Map();

function getAllGameCountsMap() {
  const rev = getOrdersRevision();
  if (rev === cachedGameCountsRev) return cachedGameCountsMap;
  const map = new Map();
  for (const o of db.orders) {
    if (!o.game_id) continue;
    let c = map.get(o.game_id);
    if (!c) {
      c = { orders: 0, success: 0, failed: 0 };
      map.set(o.game_id, c);
    }
    c.orders++;
    for (const r of o.results || []) {
      if (r.status === 'success') c.success++;
      else c.failed++;
    }
  }
  cachedGameCountsRev = rev;
  cachedGameCountsMap = map;
  return map;
}

function gameCounts(gameId) {
  return getAllGameCountsMap().get(gameId) || { orders: 0, success: 0, failed: 0 };
}

function adminGame(g) {
  return { ...g, stats: gameCounts(g.id) };
}

/* ------------------------------------------------------------------ */
/* Public                                                              */
/* ------------------------------------------------------------------ */

app.get('/api/health', (req, res) => {
  const dbi = dbBackendInfo();
  const st = storeStats();
  res.json({
    ok: true,
    uptime_s: Math.round(process.uptime()),
    time: nowIso(),
    memory_rss_mb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
    db_backend: dbi.backend,
    db_bytes: st.db_bytes,
    queue: queueStats(),
  });
});

app.get('/api/config', (req, res) => {
  const s = db.settings || defaultSettings();
  res.json({
    registrations_open: s.registrations_open !== false,
    signup_bonus_paise: s.signup_bonus_paise || 0,
    referral_bonus_paise: s.referral_bonus_paise || 0,
    min_deposit_paise: s.min_deposit_paise || 1000,
    max_quantity: config.maxQuantity,
    concurrency: config.concurrency,
    proxy: proxySummary(),
    two_captcha: Boolean(config.twoCaptchaKey),
    currency: 'INR',
  });
});

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

app.post('/api/auth/register', authLimiter, async (req, res) => {
  const s = db.settings || {};
  if (s.registrations_open === false) return res.status(403).json({ error: 'New registrations are currently closed.' });
  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const email = String(req.body?.email || '').trim().slice(0, 120);
  const refCode = String(req.body?.referral_code || '').trim().toUpperCase();
  if (!/^[a-z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: 'Username must be 3–20 characters: letters, numbers or underscore.' });
  if (password.length < 6 || password.length > 72) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  if (email && !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Email is not valid.' });
  if (getUserByLogin(username)) return res.status(409).json({ error: 'That username is already taken.' });

  let referrer = null;
  if (refCode) {
    referrer = getUserByReferralCode(refCode);
    if (!referrer) return res.status(400).json({ error: 'Referral code not found.' });
  }

  const passwordHash = await hashPasswordAsync(password);
  if (getUserByLogin(username)) return res.status(409).json({ error: 'That username is already taken.' });

  const user = {
    id: newId(),
    username,
    email,
    password_hash: passwordHash,
    role: 'user',
    balance_paise: 0,
    referral_code: randomCode(8),
    referred_by: referrer ? referrer.id : null,
    referral_earnings_paise: 0,
    disabled: false,
    created_at: nowIso(),
  };
  addUserToDB(user);

  if ((s.signup_bonus_paise || 0) > 0) {
    adjustBalance(user.id, s.signup_bonus_paise, 'signup_bonus', 'Welcome bonus');
  }
  if (referrer && (s.referral_bonus_paise || 0) > 0) {
    referrer.referral_earnings_paise = (referrer.referral_earnings_paise || 0) + s.referral_bonus_paise;
    adjustBalance(referrer.id, s.referral_bonus_paise, 'referral_bonus', `Referral bonus — ${username} joined`, { force: true });
  }
  saveDB();
  createSession(res, user, req);
  res.status(201).json({ user: publicUser(user) });
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!username || !password) return res.status(400).json({ error: 'Username and password are required.' });
  const user = getUserByLogin(username);
  if (!user || !(await verifyPasswordAsync(password, user.password_hash))) return res.status(401).json({ error: 'Wrong username or password.' });
  if (user.disabled) return res.status(403).json({ error: 'This account has been disabled.' });
  createSession(res, user, req);
  res.json({ user: publicUser(user) });
});

app.post('/api/auth/logout', (req, res) => {
  destroySession(req, res);
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user), settings: publicSettings() });
});

app.post('/api/auth/password', requireAuth, async (req, res) => {
  const current = String(req.body?.current || '');
  const next = String(req.body?.next || '');
  if (!(await verifyPasswordAsync(current, req.user.password_hash))) return res.status(400).json({ error: 'Current password is wrong.' });
  if (next.length < 6 || next.length > 72) return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  req.user.password_hash = await hashPasswordAsync(next);
  saveDB();
  res.json({ ok: true });
});

function publicSettings() {
  const s = db.settings || defaultSettings();
  return {
    registrations_open: s.registrations_open !== false,
    signup_bonus_paise: s.signup_bonus_paise || 0,
    referral_bonus_paise: s.referral_bonus_paise || 0,
    min_deposit_paise: s.min_deposit_paise || 1000,
    pay_note: s.pay_note || '',
    pay_qr: s.pay_qr || '',
    worker_concurrency: s.worker_concurrency || 0,
    browser_light: s.browser_light !== false,
    browser_fast: s.browser_fast !== false,
    browser_cache: s.browser_cache !== false,
  };
}

/* ------------------------------------------------------------------ */
/* User API                                                            */
/* ------------------------------------------------------------------ */

const api = express.Router();
api.use(requireAuth);

api.get('/auth/me', (req, res) => res.json({ user: publicUser(req.user), settings: publicSettings() }));

api.get('/games', (req, res) => {
  const games = db.games
    .filter((g) => g.enabled !== false)
    .map((g) => ({
      id: g.id,
      name: g.name,
      category: g.category || 'General',
      url: g.url,
      domain: g.domain || '',
      logo_url: g.logo_url || '',
      adapter: g.adapter || 'browser',
      price_different_paise: g.price_different_paise || 0,
      price_same_paise: g.price_same_paise || 0,
      invite_required: !!g.invite_required,
      notes: g.notes || '',
      builtIn: !!g.builtIn,
    }));
  res.json({ games });
});

const idempotency = new Map();
function idemKey(userId, key) {
  return `${userId}:${key}`;
}

api.post('/orders', (req, res) => {
  try {
    const { game_id: gameId, invite_code: inviteRaw, ip_mode: ipMode, speed, quantity, idempotency_key: ikey } = req.body || {};
    if (ikey) {
      const k = idemKey(req.user.id, String(ikey).slice(0, 80));
      const prev = idempotency.get(k);
      if (prev && Date.now() - prev.at < 10 * 60 * 1000) {
        const existing = getOrder(prev.orderId);
        if (existing) return res.status(200).json({ order: existing, idempotent: true });
      }
    }
    const foundGame = getGameById(gameId);
    const game = foundGame && foundGame.enabled !== false ? foundGame : null;
    if (!game) return res.status(400).json({ error: 'Selected service is not available.' });
    const qtyNum = Number(quantity);
    if (!Number.isFinite(qtyNum) || qtyNum < 1 || qtyNum > config.maxQuantity || Math.floor(qtyNum) !== qtyNum) {
      return res.status(400).json({ error: `Quantity must be a whole number between 1 and ${config.maxQuantity}.` });
    }
    let invite = String(inviteRaw || '').trim().slice(0, 64);
    if (game.invite_required && !invite) {
      if (game.url.startsWith('/demo')) invite = 'DEMO123';
      else return res.status(400).json({ error: `An invitation code is required for ${game.name}.` });
    }
    const order = createOrder({
      user: req.user,
      game,
      targetUrl: game.url,
      signupUrl: game.signup_url || '',
      inviteCode: invite,
      ipMode: ipMode === 'same' ? 'same' : 'different',
      speed,
      quantity: qtyNum,
    });
    if (ikey) {
      const now = Date.now();
      idempotency.set(idemKey(req.user.id, String(ikey).slice(0, 80)), { orderId: order.id, at: now });
      if (idempotency.size > 500) {
        for (const [k, v] of idempotency) {
          if (now - v.at >= 10 * 60 * 1000) idempotency.delete(k);
        }
        while (idempotency.size > 500) {
          const first = idempotency.keys().next().value;
          idempotency.delete(first);
        }
      }
    }
    res.status(201).json({ order });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not create order.' });
  }
});

api.get('/orders', (req, res) => {
  const all = req.query.all === '1' && req.user.role === 'admin';
  res.json({ orders: listOrders({ user: req.user, all }), scope: all ? 'all' : 'mine' });
});

function canSeeOrder(user, order) {
  return user.role === 'admin' || order.user_id === user.id;
}

api.get('/orders/:id', (req, res) => {
  const order = getOrder(req.params.id);
  if (!order || !canSeeOrder(req.user, order)) return res.status(404).json({ error: 'Order not found.' });
  res.json({ order });
});

api.get('/orders/:id/stream', (req, res) => {
  const initial = getOrder(req.params.id);
  if (!initial || !canSeeOrder(req.user, initial)) return res.status(404).json({ error: 'Order not found.' });

  req.setTimeout?.(0);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let closed = false;
  let lastRev = '';
  const revisionOf = (o) => `${o.status}|${o.summary?.done ?? 0}|${(o.results || []).length}|${(o.logs || []).length}|${o.refunded_paise || 0}`;
  const isTerminal = (o) => ['completed', 'failed', 'cancelled'].includes(o.status);

  function sendOrder(o) {
    if (closed) return;
    const rev = revisionOf(o);
    if (rev === lastRev) return;
    lastRev = rev;
    res.write(`event: order\ndata: ${JSON.stringify({ order: o })}\n\n`);
  }

  let pollTimer = null;
  let pingTimer = null;
  function cleanup() {
    if (closed) return;
    closed = true;
    if (pollTimer) clearInterval(pollTimer);
    if (pingTimer) clearInterval(pingTimer);
    pollTimer = null;
    pingTimer = null;
    try { res.end(); } catch {}
  }

  req.on('close', cleanup);
  sendOrder(initial);
  if (isTerminal(initial)) return cleanup();

  pollTimer = setInterval(() => {
    const o = getOrder(req.params.id);
    if (!o || !canSeeOrder(req.user, o)) return cleanup();
    sendOrder(o);
    if (isTerminal(o)) cleanup();
  }, 500);
  pingTimer = setInterval(() => {
    if (!closed) res.write(': ping\n\n');
  }, 15000);
  pollTimer.unref?.();
  pingTimer.unref?.();
});

api.post('/orders/:id/cancel', (req, res) => {
  const existing = getOrder(req.params.id);
  if (!existing || !canSeeOrder(req.user, existing)) return res.status(404).json({ error: 'Order not found.' });
  const order = cancelOrder(req.params.id, req.user);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.forbidden) return res.status(403).json({ error: 'Not your order.' });
  res.json({ order });
});

api.get('/orders/:id/download', (req, res) => {
  const order = getOrder(req.params.id);
  if (!order || !canSeeOrder(req.user, order)) return res.status(404).json({ error: 'Order not found.' });
  const lines = [
    '============================================================',
    '                 REGISTRATION RESULTS',
    '============================================================',
    `Order Reference : ${order.reference}`,
    `Target          : ${order.target_name} (${order.target_url})`,
    `User            : ${order.username || ''}`,
    `Created         : ${order.created_at}`,
    `Invitation Code : ${order.invite_code || '-'}`,
    `IP Mode         : ${order.ip_mode === 'same' ? 'Same IP' : 'Different IP per signup'}`,
    `Quantity        : ${order.quantity}   Success: ${order.summary.success}   Failed: ${order.summary.failed}   OTP required: ${order.summary.otp_required}`,
    `Charged         : Rs ${((order.total_paise || 0) / 100).toFixed(2)}   Refunded: Rs ${((order.refunded_paise || 0) / 100).toFixed(2)}`,
    '',
    ['#', 'phone', 'password', 'invite_code', 'uid', 'nickname', 'ip', 'status', 'message', 'screenshot'].join('\t'),
  ];
  for (const r of order.results || []) {
    lines.push([
      r.index, r.phone || r.email || '', r.password || '', r.invite_code || '', r.uid || '', r.nickname || '', r.ip || '', r.status, (r.message || '').replace(/\s+/g, ' '), r.screenshot || '',
    ].join('\t'));
  }
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="results-${order.reference}.txt"`);
  res.send(lines.join('\r\n'));
});

/* ---------------------------- Wallet ------------------------------ */

api.get('/wallet', (req, res) => {
  const txs = getUserTransactions(req.user.id, 100).map(publicTx);
  const deps = getUserDeposits(req.user.id, 30).map(publicDeposit);
  res.json({ balance_paise: req.user.balance_paise || 0, transactions: txs, deposits: deps, min_deposit_paise: db.settings.min_deposit_paise || 1000, pay_note: db.settings.pay_note || '', pay_qr: db.settings.pay_qr || '' });
});

function publicDeposit(d) {
  return {
    id: d.id, reference: d.reference, user_id: d.user_id, username: d.username || '', amount_paise: d.amount_paise, method: d.method,
    txn_reference: d.txn_reference || '', status: d.status, note: d.note || '', created_at: d.created_at, reviewed_at: d.reviewed_at || null,
  };
}

api.post('/wallet/deposit', (req, res) => {
  const s = db.settings || {};
  const min = s.min_deposit_paise || 1000;
  const amount = parseAmount(req.body?.amount_paise, { min, max: 50_000_000 });
  if (amount === null) return res.status(400).json({ error: `Amount must be between Rs ${(min / 100).toFixed(0)} and Rs 5,00,000.` });
  const method = ['upi', 'bank', 'usdt'].includes(req.body?.method) ? req.body.method : 'upi';
  const txnRef = String(req.body?.reference || '').trim().slice(0, 60);
  if (txnRef.length < 4) return res.status(400).json({ error: 'Enter the UPI / bank transaction reference (UTR).' });
  if (getUserDeposits(req.user.id, 1000).some((d) => d.txn_reference === txnRef && d.status !== 'rejected')) {
    return res.status(409).json({ error: 'That transaction reference has already been submitted.' });
  }
  const dep = {
    id: newId(6),
    reference: `DEP-${randomCode(6)}`,
    user_id: req.user.id,
    username: req.user.username,
    amount_paise: amount,
    method,
    txn_reference: txnRef,
    status: 'pending',
    note: '',
    created_at: nowIso(),
  };
  addDepositToDB(dep);
  saveDB();
  res.status(201).json({ deposit: publicDeposit(dep) });
});

api.get('/referrals', (req, res) => {
  const referred = getReferredUsers(req.user.id);
  res.json({
    code: req.user.referral_code,
    earnings_paise: req.user.referral_earnings_paise || 0,
    bonus_paise: db.settings.referral_bonus_paise || 0,
    referred_count: referred.length,
    referred: referred.slice(0, 20).map((u) => ({ username: u.username, created_at: u.created_at })),
  });
});

api.post('/gift/redeem', (req, res) => {
  const code = String(req.body?.code || '').trim().toUpperCase();
  if (!code) return res.status(400).json({ error: 'Enter a gift code.' });
  const foundGift = getGiftCodeByCode(code);
  const gift = foundGift && foundGift.active !== false ? foundGift : null;
  if (!gift) return res.status(404).json({ error: 'Gift code not found or inactive.' });
  gift.claims = gift.claims || [];
  if (gift.claims.some((c) => c.user_id === req.user.id)) return res.status(400).json({ error: 'You have already redeemed this code.' });
  if (gift.claims.length >= gift.max_claims) return res.status(400).json({ error: 'This gift code has been fully claimed.' });
  gift.claims.push({ user_id: req.user.id, username: req.user.username, at: nowIso() });
  adjustBalance(req.user.id, gift.amount_paise, 'gift', `Gift code ${gift.code}`, { force: true });
  saveDB();
  res.json({ credit_paise: gift.amount_paise, balance_paise: req.user.balance_paise });
});

app.use('/api', api);

/* ------------------------------------------------------------------ */
/* Admin API                                                           */
/* ------------------------------------------------------------------ */

const admin = express.Router();
admin.use(requireAdmin);

admin.get('/stats', (req, res) => {
  const todayMs = new Date().setHours(0, 0, 0, 0);
  let ordersToday = 0, activeOrders = 0, success = 0, failed = 0, otp = 0, revenue = 0;
  for (const o of db.orders) {
    if (Date.parse(o.created_at || '') >= todayMs) ordersToday++;
    if (o.status === 'queued' || o.status === 'running') activeOrders++;
    revenue += Math.max(0, (o.total_paise || 0) - (o.refunded_paise || 0));
    for (const r of o.results || []) {
      if (r.status === 'success') success++;
      else if (r.status === 'otp_required') otp++;
      else failed++;
    }
  }
  let pendingCount = 0, pendingAmount = 0;
  for (const d of db.deposits) {
    if (d.status === 'pending') {
      pendingCount++;
      pendingAmount += d.amount_paise;
    }
  }
  const processed = success + failed + otp;
  const recent = db.orders.slice(0, 8).map((o) => ({
    id: o.id, reference: o.reference, username: o.username || '', target_name: o.target_name, quantity: o.quantity, status: o.status,
    summary: o.summary || {}, total_paise: o.total_paise || 0, refunded_paise: o.refunded_paise || 0, created_at: o.created_at,
  }));
  const games = db.games.map((g) => {
    const c = gameCounts(g.id);
    const processedGame = c.success + c.failed;
    return { id: g.id, name: g.name, enabled: g.enabled !== false, adapter: g.adapter || 'browser', ...c, success_rate: processedGame ? Math.round((c.success / processedGame) * 100) : null };
  });
  res.json({
    users: db.users.length,
    orders_total: db.orders.length,
    orders_today: ordersToday,
    signups_success: success,
    signups_failed: failed,
    signups_otp: otp,
    success_rate: processed ? Math.round((success / processed) * 100) : null,
    revenue_paise: revenue,
    wallet_liability_paise: db.users.reduce((sum, u) => sum + (u.balance_paise || 0), 0),
    pending_deposits: {
      count: pendingCount,
      amount_paise: pendingAmount,
    },
    active_orders: activeOrders,
    recent_orders: recent,
    games,
  });
});

function validateGamePayload(body, { partial = false } = {}) {
  const out = {};
  const has = (k) => body[k] !== undefined;
  if (!partial || has('name')) {
    const name = String(body.name || '').trim().slice(0, 60);
    if (!name) return { error: 'Service name is required.' };
    out.name = name;
  }
  if (!partial || has('url')) {
    const u = normalizeUrl(body.url, { allowRelative: true });
    if (u.error) return { error: 'Target URL is not valid.' };
    out.url = u.url;
    if (u.url.startsWith('/')) out.domain = 'demo.local';
    else {
      try { out.domain = new URL(u.url).hostname; } catch { out.domain = ''; }
    }
  }
  if (!partial || has('signup_url')) {
    const raw = String(body.signup_url || '').trim();
    if (raw) {
      const u = normalizeUrl(raw, { allowRelative: true });
      if (u.error) return { error: 'Signup URL is not valid.' };
      out.signup_url = u.url;
    } else out.signup_url = '';
  }
  if (!partial || has('category')) out.category = String(body.category || 'General').trim().slice(0, 30) || 'General';
  if (!partial || has('adapter')) {
    const a = String(body.adapter || 'browser');
    if (!['browser', '13l', 'webapi'].includes(a)) return { error: 'Adapter must be "browser", "13l" or "webapi".' };
    out.adapter = a;
  }
  if (!partial || has('api_origin')) {
    const raw = String(body.api_origin || '').trim();
    if (raw) {
      try {
        const u = new URL(raw);
        if (!/^https?:$/.test(u.protocol)) throw new Error('bad');
        out.api_origin = u.origin;
      } catch { return { error: 'API origin must be a valid http(s) URL.' }; }
    } else out.api_origin = '';
  }
  if (!partial || has('logo_url')) {
    const raw = String(body.logo_url || '').trim();
    if (raw) {
      if (!/^(https?:\/\/|data:image\/)/i.test(raw)) return { error: 'Logo URL must be an http(s) URL or a data:image URL.' };
      out.logo_url = raw.slice(0, 600);
    } else out.logo_url = '';
  }
  for (const key of ['price_different_paise', 'price_same_paise']) {
    if (!partial || has(key)) {
      const n = parseAmount(body[key] ?? 0, { min: 0, max: 10_000_000 });
      if (n === null) return { error: 'Prices must be between Rs 0 and Rs 1,00,000.' };
      out[key] = n;
    }
  }
  if (!partial || has('invite_required')) out.invite_required = body.invite_required === undefined ? true : Boolean(body.invite_required);
  if (!partial || has('enabled')) out.enabled = body.enabled === undefined ? true : Boolean(body.enabled);
  if (!partial || has('notes')) out.notes = String(body.notes || '').trim().slice(0, 400);
  if (has('domain')) out.domain = String(body.domain || '').trim().slice(0, 80);
  return { data: out };
}

admin.get('/games', (req, res) => {
  res.json({ games: db.games.map(adminGame) });
});

admin.post('/games', (req, res) => {
  const v = validateGamePayload(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  if (db.games.some((g) => g.url === v.data.url)) return res.status(409).json({ error: 'A service with that URL already exists.' });
  const game = { id: newId(5), builtIn: false, created_at: nowIso(), ...v.data };
  addGameToDB(game);
  saveDB();
  res.status(201).json({ game: adminGame(game) });
});

admin.put('/games/:id', (req, res) => {
  const game = getGameById(req.params.id);
  if (!game) return res.status(404).json({ error: 'Service not found.' });
  const v = validateGamePayload(req.body || {}, { partial: true });
  if (v.error) return res.status(400).json({ error: v.error });
  if (v.data.url && db.games.some((g) => g.id !== game.id && g.url === v.data.url)) return res.status(409).json({ error: 'Another service already uses that URL.' });
  Object.assign(game, v.data);
  saveDB();
  res.json({ game: adminGame(game) });
});

admin.delete('/games/:id', (req, res) => {
  const game = getGameById(req.params.id);
  if (!game) return res.status(404).json({ error: 'Service not found.' });
  if (game.builtIn) return res.status(400).json({ error: 'Built-in services cannot be deleted — disable them instead.' });
  removeGameFromDB(game.id);
  saveDB();
  res.json({ ok: true });
});

function adminUser(u, orderCount = 0) {
  return {
    id: u.id, username: u.username, email: u.email || '', role: u.role, balance_paise: u.balance_paise || 0,
    referral_code: u.referral_code || '', referral_earnings_paise: u.referral_earnings_paise || 0, referred_by: u.referred_by || null,
    disabled: !!u.disabled, created_at: u.created_at, orders_count: orderCount,
  };
}

function userOrderCountMap() {
  const map = new Map();
  for (const o of db.orders) {
    if (!o.user_id) continue;
    map.set(o.user_id, (map.get(o.user_id) || 0) + 1);
  }
  return map;
}

admin.get('/users', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  let users = [...db.users].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  if (q) users = users.filter((u) => u.username.includes(q) || (u.email || '').toLowerCase().includes(q));
  const counts = userOrderCountMap();
  res.json({ users: users.slice(0, 300).map((u) => adminUser(u, counts.get(u.id) || 0)) });
});

admin.post('/users/:id/credit', (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  const amount = parseAmount(req.body?.amount_paise, { min: -100_000_000, max: 100_000_000 });
  if (!amount) return res.status(400).json({ error: 'Enter a non-zero amount.' });
  if (amount < 0 && (user.balance_paise || 0) < -amount) return res.status(400).json({ error: 'Debit is larger than the wallet balance.' });
  const note = String(req.body?.note || '').trim().slice(0, 160) || (amount > 0 ? 'Admin credit' : 'Admin debit');
  const tx = adjustBalance(user.id, amount, amount > 0 ? 'admin_credit' : 'admin_debit', note);
  saveDB();
  res.json({ user: adminUser(user, userOrderCountMap().get(user.id) || 0), transaction: publicTx(tx) });
});

admin.post('/users/:id/role', (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (user.id === req.user.id) return res.status(400).json({ error: 'You cannot change your own role.' });
  const role = req.body?.role === 'admin' ? 'admin' : 'user';
  user.role = role;
  saveDB();
  res.json({ user: adminUser(user, userOrderCountMap().get(user.id) || 0) });
});

admin.post('/users/:id/toggle', (req, res) => {
  const user = getUserById(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (user.id === req.user.id) return res.status(400).json({ error: 'You cannot disable your own account.' });
  user.disabled = !user.disabled;
  saveDB();
  res.json({ user: adminUser(user, userOrderCountMap().get(user.id) || 0) });
});

admin.get('/deposits', (req, res) => {
  res.json({ deposits: db.deposits.slice(0, 300).map(publicDeposit) });
});

admin.post('/deposits/:id/:action', (req, res) => {
  const dep = getDepositById(req.params.id);
  if (!dep) return res.status(404).json({ error: 'Deposit not found.' });
  if (dep.status !== 'pending') return res.status(400).json({ error: `Deposit is already ${dep.status}.` });
  const action = req.params.action;
  if (action === 'approve') {
    dep.status = 'approved';
    dep.reviewed_at = nowIso();
    dep.reviewed_by = req.user.username;
    adjustBalance(dep.user_id, dep.amount_paise, 'deposit', `Deposit ${dep.reference} approved (${dep.method.toUpperCase()} ${dep.txn_reference})`, { deposit_id: dep.id, reference: dep.reference, force: true });
  } else if (action === 'reject') {
    dep.status = 'rejected';
    dep.reviewed_at = nowIso();
    dep.reviewed_by = req.user.username;
    dep.note = String(req.body?.reason || '').trim().slice(0, 160) || 'Rejected by admin';
  } else {
    return res.status(400).json({ error: 'Unknown action.' });
  }
  saveDB();
  res.json({ deposit: publicDeposit(dep) });
});

admin.get('/gift-codes', (req, res) => {
  res.json({ gift_codes: db.gift_codes.slice(0, 200) });
});

admin.post('/gift-codes', (req, res) => {
  const amount = parseAmount(req.body?.amount_paise, { min: 100, max: 10_000_000 });
  if (!amount) return res.status(400).json({ error: 'Amount must be at least Rs 1.' });
  const maxClaims = Math.floor(Number(req.body?.max_claims ?? 1));
  if (!Number.isFinite(maxClaims) || maxClaims < 1 || maxClaims > 10000) return res.status(400).json({ error: 'Max claims must be between 1 and 10000.' });
  let code = String(req.body?.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!code) code = randomCode(8);
  if (code.length < 4 || code.length > 20) return res.status(400).json({ error: 'Gift code must be 4–20 letters/numbers.' });
  if (getGiftCodeByCode(code)) return res.status(409).json({ error: 'That gift code already exists.' });
  const gift = { id: newId(6), code, amount_paise: amount, max_claims: maxClaims, claims: [], active: true, created_by: req.user.username, created_at: nowIso() };
  addGiftCodeToDB(gift);
  saveDB();
  res.status(201).json({ gift_code: gift });
});

admin.delete('/gift-codes/:id', (req, res) => {
  const removed = removeGiftCodeFromDB(req.params.id);
  if (!removed) return res.status(404).json({ error: 'Gift code not found.' });
  saveDB();
  res.json({ ok: true });
});

admin.get('/transactions', (req, res) => {
  res.json({ transactions: db.transactions.slice(0, 200).map((t) => ({ ...publicTx(t), username: t.username || '' })) });
});

admin.get('/settings', (req, res) => {
  res.json({
    settings: publicSettings(),
    integrations: {
      proxy: proxySummary(),
      database: dbBackendInfo(),
      storage: storeStats(),
      http_cache: compressionStats(),
      two_captcha: Boolean(config.twoCaptchaKey),
      concurrency: config.concurrency,
      max_quantity: config.maxQuantity,
      cache: cacheInfo(),
    },
    proxy_config: proxySettingsForAdmin(),
  });
});

admin.post('/proxy/test', async (req, res) => {
  const px = proxySummary();
  if (!px.configured) {
    return res.json({ ok: false, configured: false, proxy: px, error: px.available_provider ? 'Proxy is paused (PROXY_ENABLED=false)' : 'No residential proxy configured' });
  }
  const started = Date.now();
  // Free datacenter proxies are flaky: try up to 3 different IPs before giving up.
  const attempts = (px.provider === 'list' || px.provider === 'hybrid' || px.provider === 'proxyma') ? 3 : 1;
  let last = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const session = newSessionId();
    let proxy = null;
    let ctx = null;
    try {
      proxy = await acquireProxy(session);
      if (!proxy) {
        last = { ok: false, configured: true, proxy: px, error: px.provider === 'list' ? 'No alive free proxy found in the pool right now' : px.provider === 'proxyma' ? 'Proxyma credentials could not be fetched — check the API key' : 'Proxy credentials incomplete', attempt, duration_ms: Date.now() - started };
        if (px.provider === 'list' || px.provider === 'hybrid') { await new Promise((r) => setTimeout(r, 600)); if (attempt < attempts) continue; }
        return res.json(last);
      }
      ctx = await pwRequest.newContext({
        proxy,
        timeout: 30000,
        ignoreHTTPSErrors: true,
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36',
      });
      const r = await ctx.get('https://api.ipify.org?format=json', { timeout: 25000, failOnStatusCode: false });
      const text = (await r.text()).slice(0, 400);
      reportProxyResult(proxy, r.ok());
      last = { ok: r.ok(), configured: true, status: r.status(), body: text, session, proxy: px, via: proxy.server.replace(/^https?:\/\//, ''), attempt, duration_ms: Date.now() - started };
      if (r.ok() || attempt === attempts) return res.json(last);
    } catch (err) {
      reportProxyResult(proxy, false);
      last = { ok: false, configured: true, error: String(err.message || err).slice(0, 300), session, proxy: px, via: proxy?.server?.replace(/^https?:\/\//, ''), attempt, duration_ms: Date.now() - started };
      if (attempt === attempts) return res.json(last);
    } finally {
      try { await ctx?.dispose(); } catch {}
    }
  }
  return res.json(last || { ok: false, configured: true, proxy: px, error: 'Proxy test failed', duration_ms: Date.now() - started });
});

admin.put('/settings', (req, res) => {
  const s = db.settings;
  const body = req.body || {};
  if (body.registrations_open !== undefined) s.registrations_open = Boolean(body.registrations_open);
  for (const key of ['signup_bonus_paise', 'referral_bonus_paise']) {
    if (body[key] !== undefined) {
      const n = parseAmount(body[key], { min: 0, max: 10_000_000 });
      if (n === null) return res.status(400).json({ error: 'Bonus amounts must be between Rs 0 and Rs 1,00,000.' });
      s[key] = n;
    }
  }
  if (body.min_deposit_paise !== undefined) {
    const n = parseAmount(body.min_deposit_paise, { min: 100, max: 10_000_000 });
    if (n === null) return res.status(400).json({ error: 'Minimum deposit must be at least Rs 1.' });
    s.min_deposit_paise = n;
  }
  if (body.pay_note !== undefined) s.pay_note = String(body.pay_note || '').trim().slice(0, 400);
  if (body.pay_qr !== undefined) {
    const raw = String(body.pay_qr || '').trim();
    if (raw && !/^(https?:\/\/|data:image\/)/i.test(raw)) return res.status(400).json({ error: 'Payment QR must be an image URL (https://…) or an uploaded image.' });
    if (raw.length > 1_500_000) return res.status(400).json({ error: 'Payment QR image is too large — use an image under ~1 MB.' });
    s.pay_qr = raw;
  }
  if (body.worker_concurrency !== undefined) {
    const n = Math.floor(Number(body.worker_concurrency));
    if (!Number.isFinite(n) || n < 1 || n > 16) return res.status(400).json({ error: 'Worker concurrency must be a whole number between 1 and 16.' });
    s.worker_concurrency = setConcurrency(n);
  }
  if (body.browser_light !== undefined) {
    s.browser_light = Boolean(body.browser_light);
    config.browserLight = s.browser_light;
  }
  if (body.browser_fast !== undefined) {
    s.browser_fast = Boolean(body.browser_fast);
    config.browserFast = s.browser_fast;
  }
  if (body.browser_cache !== undefined) {
    s.browser_cache = Boolean(body.browser_cache);
    config.browserCache = s.browser_cache;
  }
  if (body.proxy_settings && typeof body.proxy_settings === 'object') {
    const ps = body.proxy_settings;
    const validProviders = ['auto', 'decodo', 'proxyma', 'scrapeops', 'hybrid', 'list', 'none'];
    const next = { ...(s.proxy_settings || {}) };
    if (ps.provider !== undefined) {
      const pv = String(ps.provider || '').trim().toLowerCase();
      if (!validProviders.includes(pv)) return res.status(400).json({ error: 'Proxy provider must be auto, proxyma, scrapeops, decodo, hybrid, list or none.' });
      next.provider = pv;
    }
    if (ps.proxyma_country !== undefined) {
      const cc = String(ps.proxyma_country || '').trim().toUpperCase();
      if (cc && cc !== 'ANY' && !/^[A-Z]{2}$/.test(cc)) return res.status(400).json({ error: 'Proxyma country must be a 2-letter code (e.g. IN) or ANY.' });
      if (cc) next.proxyma_country = cc;
    }
    for (const k of ['proxyma_api_key', 'scrapeops_api_key', 'decodo_username', 'decodo_password']) {
      if (ps[k] !== undefined) {
        const v = String(ps[k] || '').trim();
        if (v.length > 200) return res.status(400).json({ error: 'Proxy credential value is too long.' });
        if (v) next[k] = v; // blank keeps the saved value
      }
    }
    s.proxy_settings = next;
    applyProxySettings(next);
  }
  saveDB();
  res.json({ settings: publicSettings(), proxy_config: proxySettingsForAdmin() });
});

app.use('/api/admin', admin);

/* ------------------------------------------------------------------ */
/* Static files, screenshots, demo target, SPA fallback                */
/* ------------------------------------------------------------------ */

app.use('/shots', express.static(shotsDirPath(), { fallthrough: false, maxAge: '1h', etag: true }));
registerDemoRoutes(app);
app.use('/assets', express.static(path.join(ROOT_DIR, 'public/assets'), { maxAge: '7d', etag: true, lastModified: true }));
app.use(express.static(path.join(ROOT_DIR, 'public'), {
  extensions: ['html'],
  maxAge: '1h',
  etag: true,
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  return res.status(404).send('Not found');
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[server] error:', err.message);
  if (res.headersSent) return;
  res.status(err.status && err.status < 500 ? err.status : 500).json({ error: err.status && err.status < 500 ? err.message : 'Internal server error' });
});

/* ------------------------------------------------------------------ */

await loadDB();
// Proxy provider + credentials saved from Admin → Settings override the env.
try { applyProxySettings(db.settings.proxy_settings); } catch (err) { console.error('[server] proxy settings apply failed:', err.message); }
if (Number(db.settings.worker_concurrency) >= 1) setConcurrency(db.settings.worker_concurrency);
if (db.settings.browser_light === false) config.browserLight = false;
if (db.settings.browser_fast === false) config.browserFast = false;
if (db.settings.browser_cache === false) config.browserCache = false;
recoverInterruptedOrders();

const server = app.listen(config.port, '0.0.0.0', () => {
  console.log(`[server] panel listening on http://0.0.0.0:${config.port}`);
  const px = proxySummary();
  const pxDesc = px.configured
    ? (px.provider === 'list' ? `${px.label} (public proxy lists)` : `${px.label} (${px.host}:${px.port}) country=${px.country || 'any'}`)
    : 'NOT configured (direct connections)';
  const dbi = dbBackendInfo();
  console.log(`[server] proxy: ${pxDesc} | 2captcha: ${config.twoCaptchaKey ? 'on' : 'off'} | concurrency: ${config.concurrency} | admin: ${config.adminUsername} | db: ${dbi.configured ? dbi.backend + ' (' + dbi.table + ')' : 'local file'}`);
  if (config.proxyEnabled && proxyProvider() === 'list') startProxyPoolKeeper();
});
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 30000;

function shutdown(signal) {
  console.log(`[server] ${signal} received, shutting down`);
  server.close(() => {});
  Promise.allSettled([flushDB(), closeBrowser()]).finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 4000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
