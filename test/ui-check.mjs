/**
 * Browser-level UI check: boots the server on an isolated port/data dir and
 * walks through every user page (register → dashboard → deposits shortcut →
 * new order (demo) → order detail → orders → wallet/deposit → account) and
 * every admin page (dashboard, games & pricing, all orders, users, deposits,
 * gift codes, settings), capturing console/page errors and screenshots.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 7898;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = path.join(os.tmpdir(), `signup-panel-ui-${Date.now()}`);
const SHOT_DIR = path.join(os.tmpdir(), 'signup-panel-ui-shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const ADMIN_PASSWORD = 'ui-admin-pass';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
const fails = [];
function check(cond, label, extra = '') {
  if (cond) console.log(`  ok   ${label}`);
  else { fails.push(label); console.log(`  FAIL ${label} ${extra}`); }
}
async function waitFor(fn, ms, label) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    try { const v = await fn(); if (v) return v; } catch {}
    await sleep(300);
  }
  throw new Error(`timeout: ${label}`);
}

const server = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR, ADMIN_USERNAME: 'admin', ADMIN_PASSWORD, WORKER_CONCURRENCY: '2', MAX_QUANTITY: '10', HEADLESS: 'true', DECODO_USERNAME: '', DECODO_PASSWORD: '', PROXY_ENABLED: 'false', PROXY_PROVIDER: 'none' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });

let browser;
try {
  await waitFor(async () => (await fetch(BASE + '/api/health')).ok, 20000, 'server');

  browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('dialog', (d) => d.accept());

  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('#authScreen:not(.hidden)');
  check(true, 'auth screen shown for anonymous visitor');
  check(await page.locator('#loginPanel').isVisible(), 'login panel visible by default');
  await page.screenshot({ path: path.join(SHOT_DIR, '01-auth.png') });

  // register → normal user lands on the member dashboard
  await page.click('#tabRegister');
  check(await page.locator('#registerPanel').isVisible(), 'register panel opens from auth switch');
  await page.fill('#regUser', 'tester');
  await page.fill('#regEmail', 'tester@example.com');
  await page.fill('#regPass', 'tester123');
  await page.click('#registerForm button[type=submit]');
  await page.waitForSelector('#app:not(.hidden)');
  await page.waitForSelector('#view-dashboard:not(.hidden)');
  check(true, 'registered and entered app on member dashboard');
  await waitFor(async () => (await page.locator('#memberBalance').innerText()).startsWith('₹'), 5000, 'member balance');
  check((await page.locator('#memberBalance').innerText()) === '₹10.00', 'member wallet balance rendered', await page.locator('#memberBalance').innerText());
  check(await page.locator('#adminNav').evaluate((el) => el.classList.contains('hidden')), 'admin nav hidden for normal user');
  check(await page.locator('.member-dock a').count() === 3, 'member dock has Dashboard / Wallet / Account');
  await page.screenshot({ path: path.join(SHOT_DIR, '02-dashboard.png'), fullPage: true });

  // normal user cannot open admin pages by hash
  await page.evaluate(() => { location.hash = '#admin-dashboard'; });
  await sleep(500);
  check(await page.locator('#view-admin-dashboard').evaluate((el) => el.classList.contains('hidden')), 'non-admin redirected away from admin view');
  check(await page.locator('#view-new').isVisible(), 'non-admin admin-hash falls back to New Order');

  // new order page — custom service picker with game logos
  await page.click('.nav-item[data-view="new"]');
  await page.waitForSelector('#view-new:not(.hidden)');
  check(await page.locator('#gameSelect option').count() >= 45, 'games populated in select (47 services)');
  check(await page.locator('#gamePickerBtn').isVisible(), 'service picker button visible');
  await page.click('#gamePickerBtn');
  await page.waitForSelector('#gamePickerMenu:not(.hidden)');
  const gameOpts = await page.locator('#gamePickerMenu .game-option').count();
  check(gameOpts >= 45, 'service picker lists all games', String(gameOpts));
  const logoImgs = await page.locator('#gamePickerMenu img.game-logo').count();
  check(logoImgs >= 44, 'game logos rendered in service picker', String(logoImgs));
  await sleep(2500);
  const loadedLogos = await page.evaluate(() => [...document.querySelectorAll('#gamePickerMenu img.game-logo')].filter((i) => i.complete && i.naturalWidth > 0).length);
  check(loadedLogos >= 20, 'game logo images load in service picker', String(loadedLogos));
  await page.screenshot({ path: path.join(SHOT_DIR, '03-new-order-picker.png'), fullPage: false });
  await page.click('#gamePickerMenu .game-option[data-game-id="demo"]');
  await page.waitForSelector('#gamePickerMenu.hidden', { state: 'attached' });
  check((await page.locator('#gamePickerCurrent').innerText()).includes('Demo Site'), 'selecting a game from picker updates selected service');
  check((await page.locator('#gameSelect').inputValue()) === 'demo', 'native select synced with picker');
  await page.screenshot({ path: path.join(SHOT_DIR, '03-new-order.png'), fullPage: true });

  // create demo order via UI
  await sleep(150);
  check(await page.locator('#priceDiffTag').innerText() === '₹1.00', 'price tag shows demo different price', await page.locator('#priceDiffTag').innerText());
  check(!(await page.locator('#startBtn').isDisabled()), 'start button enabled (balance covers order)');
  await page.fill('#inviteCode', 'DEMO123');
  check((await page.locator('#sumInvite').innerText()) === 'DEMO123', 'summary reflects invite code');
  await page.click('#qtyPlus');
  check((await page.locator('#sumQty').innerText()) === '2', 'quantity stepper updates summary');
  await page.click('#startBtn');
  await page.waitForSelector('#view-order:not(.hidden)', { timeout: 15000 });
  check(true, 'order detail view opened after start');
  const final = await waitFor(async () => {
    const txt = await page.locator('#odStatus').innerText();
    return /completed|failed|cancelled/i.test(txt) ? txt : null;
  }, 120000, 'order completion in UI');
  check(/completed/i.test(final), 'demo order completed in UI', final);
  const rowCount = await page.locator('#odResults tr').count();
  check(rowCount === 2, 'two result rows rendered', String(rowCount));
  const logLen = (await page.locator('#odLog').innerText()).length;
  check(logLen > 20, 'live log rendered');
  await page.screenshot({ path: path.join(SHOT_DIR, '04-order-detail.png'), fullPage: true });

  // orders list
  await page.click('#backToOrders');
  await page.waitForSelector('#view-orders:not(.hidden)');
  await page.waitForSelector('#ordersList .order-row');
  check((await page.locator('#ordersTitle').innerText()) === 'My orders', 'orders page title is My orders');
  check(await page.locator('#ordersList .order-row').count() === 1, 'orders list shows the order');
  await page.waitForTimeout(600); // let the orders poll tick once (regression: #view-admin-orders reference)
  await page.screenshot({ path: path.join(SHOT_DIR, '05-orders.png'), fullPage: true });

  // wallet (user) + deposit request
  await page.click('.nav-item[data-view="wallet"]');
  await page.waitForSelector('#view-wallet:not(.hidden)');
  await sleep(500);
  check((await page.locator('#walBal').innerText()).startsWith('₹'), 'wallet balance rendered');
  check((await page.locator('#walHint').innerText()).length > 10, 'wallet hint / min deposit rendered');
  check((await page.locator('#payNote').innerText()).length > 5, 'payment instructions rendered');
  await page.fill('#depAmount', '50');
  await page.fill('#depRef', 'UTR99887766');
  await page.click('#depositForm button[type=submit]');
  await page.waitForSelector('#depTable tbody tr', { timeout: 8000 });
  check(await page.locator('#depTable tbody tr').count() === 1, 'deposit request row rendered for user');
  check(await page.locator('#txTable tbody tr').count() >= 2, 'transactions rendered', String(await page.locator('#txTable tbody tr').count()));
  await page.screenshot({ path: path.join(SHOT_DIR, '06-wallet.png'), fullPage: true });

  // dashboard deposits shortcut → wallet #wallet/deposits
  await page.click('.nav-item[data-view="dashboard"]');
  await page.waitForSelector('#view-dashboard:not(.hidden)');
  await waitFor(async () => (await page.locator('#memberDepositStatus').innerText()).includes('pending'), 5000, 'member deposit status');
  check((await page.locator('#memberDepositStatus').innerText()) === '1 pending', 'dashboard deposits shortcut shows pending count');
  await page.click('a.member-deposits');
  await page.waitForSelector('#view-wallet:not(.hidden)');
  await sleep(400);
  check((await page.evaluate(() => location.hash)) === '#wallet/deposits', 'dashboard Deposits shortcut navigates to #wallet/deposits');
  check(await page.locator('#depTable tbody tr').count() === 1, 'deposit history visible via dashboard shortcut');
  await page.screenshot({ path: path.join(SHOT_DIR, '07-wallet-deposits.png'), fullPage: true });

  // account
  await page.click('.nav-item[data-view="account"]');
  await page.waitForSelector('#view-account:not(.hidden)');
  await waitFor(async () => (await page.locator('#refCode').innerText()).length >= 4, 5000, 'referral code');
  check((await page.locator('#accUsername').innerText()) === 'tester', 'account profile rendered');
  await page.fill('#giftCode', 'NOPE');
  await page.click('#giftForm button[type=submit]');
  await sleep(500);
  check(!(await page.locator('#giftError').evaluate((el) => el.classList.contains('hidden'))), 'invalid gift code shows error');
  await page.screenshot({ path: path.join(SHOT_DIR, '08-account.png'), fullPage: true });

  // logout → admin login
  await page.click('#logoutBtn');
  await page.waitForSelector('#authScreen:not(.hidden)');
  await page.fill('#loginUser', 'admin');
  await page.fill('#loginPass', ADMIN_PASSWORD);
  await page.click('#loginForm button[type=submit]');
  await page.waitForSelector('#app:not(.hidden)');
  check(!(await page.locator('#adminNav').evaluate((el) => el.classList.contains('hidden'))), 'admin nav visible for admin');

  const views = ['admin-dashboard', 'admin-games', 'admin-orders', 'admin-users', 'admin-deposits', 'admin-gifts', 'admin-settings'];
  for (const v of views) {
    await page.evaluate((view) => { location.hash = `#${view}`; }, v);
    await page.waitForSelector(`#view-${v === 'admin-orders' ? 'orders' : v}:not(.hidden)`, { timeout: 5000 });
    await sleep(700);
    await page.screenshot({ path: path.join(SHOT_DIR, `09-${v}.png`), fullPage: true });
    check(true, `view ${v} renders`);
  }

  // admin dashboard content
  await page.evaluate(() => { location.hash = '#admin-dashboard'; });
  await page.waitForSelector('#view-admin-dashboard:not(.hidden)');
  await sleep(600);
  check((await page.locator('#dashFinance').innerText()).includes('Revenue'), 'admin dashboard finance metrics rendered');
  check((await page.locator('#dashStats').innerText()).includes('Total orders'), 'admin dashboard order metrics rendered');
  check(await page.locator('#dashOrders tbody tr').count() >= 1, 'admin dashboard recent orders rendered');
  check(await page.locator('#dashGames tbody tr').count() >= 2, 'admin dashboard game performance rendered');

  // admin orders (all orders scope)
  await page.evaluate(() => { location.hash = '#admin-orders'; });
  await page.waitForSelector('#view-orders:not(.hidden)');
  await sleep(500);
  check((await page.locator('#ordersTitle').innerText()) === 'All orders', 'admin All Orders title');
  check(await page.locator('#ordersScopeTabs').isVisible(), 'admin orders scope tabs visible');
  check(await page.locator('#ordersList .order-row').count() === 1, 'admin all-orders list shows the order');
  await page.waitForTimeout(600);

  // admin users & games tables
  await page.evaluate(() => { location.hash = '#admin-users'; });
  await page.waitForSelector('#view-admin-users:not(.hidden)');
  await sleep(600);
  check(await page.locator('#usersTable tbody tr').count() >= 2, 'admin users table populated');
  await page.evaluate(() => { location.hash = '#admin-games'; });
  await page.waitForSelector('#view-admin-games:not(.hidden)');
  await sleep(600);
  check(await page.locator('#gamesTable tbody tr').count() >= 47, 'admin games table populated (47 services)', String(await page.locator('#gamesTable tbody tr').count()));
  const adminLogos = await page.locator('#gamesTable img.game-logo').count();
  check(adminLogos >= 40, 'admin games table shows game logos', String(adminLogos));
  // check webapi adapter metadata shows in the edit form
  await page.click('#gamesTable [data-game-edit="6-club"]');
  await sleep(200);
  check((await page.locator('#gfAdapter').inputValue()) === 'webapi', 'webapi game opens with webapi adapter selected');
  check((await page.locator('#gfApiOrigin').inputValue()) === 'https://api.6club-api.com', 'webapi game shows API origin in admin form', await page.locator('#gfApiOrigin').inputValue());
  check((await page.locator('#gfLogo').inputValue()).startsWith('http'), 'webapi game shows logo URL in admin form');

  // admin approve deposit
  await page.evaluate(() => { location.hash = '#admin-deposits'; });
  await page.waitForSelector('#adminDepTable [data-dep-approve]', { timeout: 5000 });
  check(await page.locator('#adminDepTable tbody tr').count() === 1, 'admin deposits table shows the user deposit');
  await page.click('#adminDepTable [data-dep-approve]');
  await sleep(800);
  check((await page.locator('#adminDepTable').innerText()).includes('Approved'), 'deposit approved from admin UI');

  // admin: create gift code
  await page.evaluate(() => { location.hash = '#admin-gifts'; });
  await page.waitForSelector('#view-admin-gifts:not(.hidden)');
  await page.fill('#gcAmount', '25');
  await page.fill('#gcMax', '5');
  await page.fill('#gcCode', 'UIGIFT25');
  await page.click('#giftCreateForm button[type=submit]');
  await waitFor(async () => (await page.locator('#giftTable').innerText()).includes('UIGIFT25'), 5000, 'gift code row');
  check(true, 'gift code created from admin UI');

  // admin edit game price via form
  await page.evaluate(() => { location.hash = '#admin-games'; });
  await page.waitForSelector('#view-admin-games:not(.hidden)');
  await sleep(500);
  await page.click('#gamesTable [data-game-edit="13l"]');
  await sleep(200);
  check((await page.locator('#gfAdapter').inputValue()) === '13l', '13L game opens with 13l adapter selected');
  await page.fill('#gfPriceDiff', '2.5');
  await page.click('#gfSubmit');
  await sleep(700);
  check((await page.locator('#gamesTable').innerText()).includes('₹2.50'), 'game price updated via admin form');

  // admin edit a webapi game (only price) keeps the adapter & api origin
  await page.click('#gamesTable [data-game-edit="6-club"]');
  await sleep(200);
  await page.fill('#gfPriceDiff', '3.5');
  await page.click('#gfSubmit');
  await sleep(700);
  check((await page.locator('#gamesTable').innerText()).includes('webapi'), 'webapi adapter preserved after admin edit');

  // admin settings save
  await page.evaluate(() => { location.hash = '#admin-settings'; });
  await page.waitForSelector('#view-admin-settings:not(.hidden)');
  await sleep(500);
  check((await page.locator('#integrationsList').innerText()).includes('Residential proxy'), 'admin integrations rendered');
  check((await page.locator('#integrationsList').innerText()).includes('Database'), 'admin integrations shows database backend');
  await page.fill('#stPayNote', 'Pay via UPI to demo@upi and submit UTR.');
  // payment QR: upload an image → preview → clear → save a QR URL and see it on the user wallet page
  const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  await page.setInputFiles('#stPayQrFile', { name: 'qr.png', mimeType: 'image/png', buffer: png1x1 });
  await waitFor(async () => (await page.locator('#stPayQrPreview').getAttribute('src') || '').startsWith('data:image'), 5000, 'qr preview');
  check(true, 'admin QR upload previews');
  await page.click('#stPayQrClear');
  check(await page.locator('#stPayQrPreview').evaluate((el) => el.classList.contains('hidden')), 'admin QR remove hides preview');
  const qrData = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#fff"/><rect x="8" y="8" width="48" height="48" fill="#000"/></svg>').toString('base64');
  await page.fill('#stPayQrUrl', qrData);
  check(await page.locator('#stPayQrPreview').isVisible(), 'admin QR preview shows for entered QR');
  await page.click('#settingsForm button[type=submit]');
  await sleep(700);
  // proxy provider + keys are admin-configurable (persisted in DB, masked in API/UI)
  check(await page.locator('#stProxyProvider').count() === 1, 'admin proxy provider selector rendered');
  await page.selectOption('#stProxyProvider', 'proxyma');
  await page.fill('#stProxymaKey', 'testproxymakey0123456789abcdefyz');
  await page.click('#settingsForm button[type=submit]');
  await sleep(700);
  check(/saved test••••yz/.test(await page.locator('#stProxymaKeyState').innerText()), 'proxyma key saved + masked in admin UI', await page.locator('#stProxymaKeyState').innerText());
  check((await page.locator('#stProxymaKey').inputValue()) === '', 'raw proxyma key input cleared after save');
  let pxText = await page.evaluate(async () => (await fetch('/api/admin/settings')).text());
  check(!pxText.includes('testproxymakey0123456789abcdefyz'), 'raw proxyma key never returned by admin API');
  let pxInfo = JSON.parse(pxText);
  check(pxInfo.proxy_config.provider === 'proxyma' && pxInfo.proxy_config.effective === 'proxyma' && pxInfo.proxy_config.proxyma_key_set === true, 'proxy provider saved and effective', JSON.stringify(pxInfo.proxy_config));
  await page.selectOption('#stProxyProvider', 'list');
  await page.click('#settingsForm button[type=submit]');
  await sleep(700);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('#app:not(.hidden)');
  await page.evaluate(() => { location.hash = '#admin-settings'; });
  await page.waitForSelector('#view-admin-settings:not(.hidden)');
  await waitFor(async () => (await page.locator('#stProxyProvider').inputValue()) === 'list', 5000, 'proxy provider persisted');
  await sleep(300);
  check(true, 'proxy provider persisted after reload');
  check(/saved test••••yz/.test(await page.locator('#stProxymaKeyState').innerText()), 'saved proxyma key retained when left blank');
  // simulated signing out is not needed: the page was reloaded cleanly but tests continue with the same session
  await page.click('#settingsForm button[type=submit]');
  await sleep(700);
  check(await page.locator('#adminTxTable tbody tr').count() >= 3, 'admin transactions table populated');
  await page.evaluate(() => { location.hash = '#wallet'; });
  await page.waitForSelector('#view-wallet:not(.hidden)');
  await waitFor(async () => !(await page.locator('#payQrBox').evaluate((el) => el.classList.contains('hidden'))), 5000, 'wallet QR box');
  check((await page.locator('#payQrImg').getAttribute('src') || '').startsWith('data:image'), 'payment QR shown on user wallet page');

  // Expected noise: 401 from the initial anonymous /api/auth/me probe and a 404 from the deliberately bad gift code.
  const unexpected = errors.filter((e) => !/Failed to load resource: the server responded with a status of (401|404)/.test(e));
  console.log('\nconsole/page errors:', errors.length, `(unexpected: ${unexpected.length})`);
  for (const e of errors.slice(0, 20)) console.log('  -', e);
  if (unexpected.length) { fails.push('unexpected console errors'); for (const e of unexpected) console.log('  !!', e); }
  console.log('screenshots in', SHOT_DIR);
} catch (err) {
  fails.push('exception');
  console.error('UI CHECK ERROR:', err.message);
  console.error('--- server log tail ---\n' + serverLog.slice(-2500));
} finally {
  try { await browser?.close(); } catch {}
  try { server.kill(); } catch {}
  await sleep(300);
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
}
console.log(fails.length ? `\n${fails.length} UI CHECK(S) FAILED: ${fails.join(', ')}` : '\nALL UI CHECKS PASSED');
process.exit(fails.length ? 1 : 0);
