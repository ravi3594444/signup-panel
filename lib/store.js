import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { hashPassword, newId, randomCode } from './password.js';
import { CATALOG_GAMES } from './catalog.js';
import { loadRemoteDB, saveRemoteDB } from './dbBackend.js';

const dbFile = path.join(config.dataDir, 'db.json');
const shotsDir = path.join(config.dataDir, 'shots');
const MAX_ORDERS = 300;
const MAX_TRANSACTIONS = 5000;

export const db = {
  users: [],
  sessions: [],
  games: [],
  orders: [],
  transactions: [],
  deposits: [],
  gift_codes: [],
  settings: {},
};

function nowIso() {
  return new Date().toISOString();
}

export function defaultSettings() {
  return {
    registrations_open: true,
    signup_bonus_paise: 1000, // Rs 10 credited to every new account
    referral_bonus_paise: 500, // Rs 5 to the referrer
    min_deposit_paise: 1000, // Rs 10
    pay_note: 'Pay to the UPI ID / account shared by the admin, then submit the UTR / transaction reference below. Your wallet is credited after the admin verifies the payment.',
    pay_qr: '', // optional payment QR code (https URL or data:image/... URL) set from Admin → Settings
    worker_concurrency: 0, // 0 = use WORKER_CONCURRENCY env; 1–16 overrides live from Admin → Settings
    browser_light: true, // block images/fonts/media in browser workers to save mobile data
    browser_fast: true, // faster typing/click/settle delays in browser workers
    browser_cache: true, // cache JS/CSS assets across browser signups (saves proxy data)
  };
}

function seedGames() {
  const now = nowIso();
  const demo = {
    id: 'demo',
    name: 'Demo Site (local test)',
    category: 'Demo',
    url: '/demo',
    signup_url: '',
    domain: 'demo.local',
    adapter: 'browser',
    price_different_paise: 100,
    price_same_paise: 80,
    enabled: true,
    builtIn: true,
    invite_required: true,
    notes: 'Built-in test target: phone + invite code (DEMO123) + passwords + "Slide to verify" captcha. Runs through the stealth browser worker.',
    created_at: now,
  };
  // Zenvix-style service catalog (46 sites, prices in paise). 13L keeps its
  // direct API adapter; the rest use the generic stealth-browser worker.
  const catalog = CATALOG_GAMES.map((g) => {
    const game = { ...g, builtIn: true, created_at: now };
    if (game.id === '13l') game.signup_url = 'https://13l.bet/register';
    return game;
  });
  return [demo, ...catalog];
}

function ensureAdmin() {
  const hasAdmin = db.users.some((u) => u.role === 'admin');
  if (hasAdmin) return;
  const username = (config.adminUsername || 'admin').toLowerCase();
  const user = {
    id: newId(),
    username,
    email: '',
    password_hash: hashPassword(config.adminPassword || 'admin123'),
    role: 'admin',
    balance_paise: 0,
    referral_code: randomCode(8),
    referred_by: null,
    disabled: false,
    created_at: nowIso(),
  };
  db.users.push(user);
  db.settings = { ...defaultSettings(), ...db.settings, admin_bootstrap: true };
  console.log(`[store] created admin account "${username}" (set ADMIN_USERNAME / ADMIN_PASSWORD env to change the bootstrap credentials)`);
}

function applyParsed(parsed) {
  for (const key of ['users', 'sessions', 'games', 'orders', 'transactions', 'deposits', 'gift_codes']) {
    db[key] = Array.isArray(parsed[key]) ? parsed[key] : [];
  }
  db.settings = { ...defaultSettings(), ...(parsed.settings || {}) };
  delete db.settings.admin_bootstrap;
}

export async function loadDB() {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(shotsDir, { recursive: true });
  // 1) Remote database (Supabase / Neon / Postgres) when configured; 2) local JSON file.
  let remote = null;
  try { remote = await loadRemoteDB(); } catch (err) { console.error('[store] remote DB load failed:', err.message); }
  if (remote && typeof remote === 'object') {
    try {
      applyParsed(remote);
      console.log('[store] loaded DB from remote database');
    } catch (err) {
      console.error('[store] invalid remote DB document, ignoring:', err.message);
      remote = null;
    }
  }
  if (!remote && fs.existsSync(dbFile)) {
    try {
      applyParsed(JSON.parse(fs.readFileSync(dbFile, 'utf8')));
    } catch (err) {
      console.error('[store] failed to read db.json, starting fresh:', err.message);
    }
  }
  if (!db.games.length) db.games = seedGames();
  // Keep built-in games in sync with the catalog: upgrade them to direct
  // adapters ("13l" / "webapi") when older DBs had them as "browser", and fill
  // in service logos when missing.
  for (const cat of CATALOG_GAMES) {
    const game = db.games.find((g) => g.id === cat.id && g.builtIn);
    if (!game) continue;
    if (cat.logo_url && !game.logo_url) game.logo_url = cat.logo_url;
    if ((cat.adapter === '13l' || cat.adapter === 'webapi') && game.adapter === 'browser') {
      game.adapter = cat.adapter;
      if (cat.api_origin) game.api_origin = cat.api_origin;
      game.notes = cat.notes;
    }
  }
  ensureAdmin();
  saveDB();
}

let saveTimer = null;
let dirty = false;
export function saveDB() {
  // Debounced atomic write: immediate for first change, then coalesce bursts.
  if (saveTimer) {
    dirty = true;
    return;
  }
  writeNow();
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (dirty) {
      dirty = false;
      writeNow();
    }
  }, 250);
  saveTimer.unref?.();
}

export async function flushDB() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  dirty = false;
  writeNow();
  try { await remotePromise; } catch {}
}

// Remote database writes are serialized and always push the latest snapshot.
let pendingRemote = null;
let remoteSaving = false;
let remotePromise = Promise.resolve();
function scheduleRemoteSave() {
  pendingRemote = JSON.parse(JSON.stringify(db));
  if (remoteSaving) return;
  remoteSaving = true;
  remotePromise = (async () => {
    try {
      while (pendingRemote) {
        const snap = pendingRemote;
        pendingRemote = null;
        await saveRemoteDB(snap);
      }
    } finally {
      remoteSaving = false;
    }
  })();
}

function writeNow() {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const tmp = `${dbFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
    fs.renameSync(tmp, dbFile);
  } catch (err) {
    console.error('[store] failed to save db.json:', err.message);
  }
  scheduleRemoteSave();
}

export function addOrderToDB(orderSnapshot) {
  const idx = db.orders.findIndex((x) => x.id === orderSnapshot.id);
  if (idx >= 0) db.orders[idx] = orderSnapshot;
  else db.orders.unshift(orderSnapshot);
  if (db.orders.length > MAX_ORDERS) db.orders.length = MAX_ORDERS;
  saveDB();
}

export function trimTransactions() {
  if (db.transactions.length > MAX_TRANSACTIONS) db.transactions.length = MAX_TRANSACTIONS;
}

export function shotsDirPath() {
  return shotsDir;
}
