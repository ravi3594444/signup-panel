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

// O(1) lookup indexes kept in sync with the arrays above.
const usersById = new Map();
const usersByUsername = new Map();
const usersByEmail = new Map();
const usersByReferralCode = new Map();
const referralsByReferrerId = new Map();
const sessionsByToken = new Map();
const gamesById = new Map();
const ordersById = new Map();
const giftCodesByCode = new Map();
const giftCodesById = new Map();
const depositsById = new Map();
const depositsByUserId = new Map();
const txByUserId = new Map();

let ordersRevision = 0;
let lastDbBytes = 0;
let diskWrites = 0;
let diskSkipped = 0;
let remoteWrites = 0;
let remoteSkipped = 0;
let sessionsPruned = 0;
let shotsPruned = 0;

export function getOrdersRevision() {
  return ordersRevision;
}

export function rebuildIndexes() {
  usersById.clear();
  usersByUsername.clear();
  usersByEmail.clear();
  usersByReferralCode.clear();
  referralsByReferrerId.clear();
  for (const u of db.users) {
    if (!u) continue;
    if (u.id) usersById.set(u.id, u);
    if (u.username) usersByUsername.set(String(u.username).toLowerCase(), u);
    if (u.email) usersByEmail.set(String(u.email).toLowerCase(), u);
    if (u.referral_code) usersByReferralCode.set(String(u.referral_code).toUpperCase(), u);
    if (u.referred_by) {
      let list = referralsByReferrerId.get(u.referred_by);
      if (!list) { list = []; referralsByReferrerId.set(u.referred_by, list); }
      list.push(u);
    }
  }
  sessionsByToken.clear();
  for (const s of db.sessions) {
    if (s && s.token) sessionsByToken.set(s.token, s);
  }
  gamesById.clear();
  for (const g of db.games) {
    if (g && g.id) gamesById.set(g.id, g);
  }
  ordersById.clear();
  for (const o of db.orders) {
    if (o && o.id) ordersById.set(o.id, o);
  }
  giftCodesByCode.clear();
  giftCodesById.clear();
  for (const g of db.gift_codes) {
    if (!g) continue;
    if (g.id) giftCodesById.set(g.id, g);
    if (g.code) giftCodesByCode.set(String(g.code).toUpperCase(), g);
  }
  depositsById.clear();
  depositsByUserId.clear();
  for (const d of db.deposits) {
    if (!d) continue;
    if (d.id) depositsById.set(d.id, d);
    if (d.user_id) {
      let list = depositsByUserId.get(d.user_id);
      if (!list) { list = []; depositsByUserId.set(d.user_id, list); }
      list.push(d);
    }
  }
  txByUserId.clear();
  for (const t of db.transactions) {
    if (!t || !t.user_id) continue;
    let list = txByUserId.get(t.user_id);
    if (!list) { list = []; txByUserId.set(t.user_id, list); }
    list.push(t);
  }
}

export function getUserById(id) {
  return id ? (usersById.get(id) || null) : null;
}

export function getUserByLogin(ident) {
  const key = String(ident || '').trim().toLowerCase();
  if (!key) return null;
  return usersByUsername.get(key) || usersByEmail.get(key) || null;
}

export function getUserByReferralCode(code) {
  const key = String(code || '').trim().toUpperCase();
  return key ? (usersByReferralCode.get(key) || null) : null;
}

export function getReferredUsers(userId) {
  return userId ? (referralsByReferrerId.get(userId) || []) : [];
}

export function addUserToDB(user) {
  db.users.push(user);
  if (user.id) usersById.set(user.id, user);
  if (user.username) usersByUsername.set(String(user.username).toLowerCase(), user);
  if (user.email) usersByEmail.set(String(user.email).toLowerCase(), user);
  if (user.referral_code) usersByReferralCode.set(String(user.referral_code).toUpperCase(), user);
  if (user.referred_by) {
    let list = referralsByReferrerId.get(user.referred_by);
    if (!list) { list = []; referralsByReferrerId.set(user.referred_by, list); }
    list.push(user);
  }
}

export function getGiftCodeByCode(code) {
  const key = String(code || '').trim().toUpperCase();
  return key ? (giftCodesByCode.get(key) || null) : null;
}

export function addGiftCodeToDB(gift) {
  db.gift_codes.unshift(gift);
  if (gift?.id) giftCodesById.set(gift.id, gift);
  if (gift?.code) giftCodesByCode.set(String(gift.code).toUpperCase(), gift);
}

export function removeGiftCodeFromDB(id) {
  const gift = giftCodesById.get(id);
  const idx = gift ? db.gift_codes.indexOf(gift) : db.gift_codes.findIndex((g) => g.id === id);
  if (idx < 0) return null;
  const [removed] = db.gift_codes.splice(idx, 1);
  if (removed?.id) giftCodesById.delete(removed.id);
  if (removed?.code) giftCodesByCode.delete(String(removed.code).toUpperCase());
  return removed;
}

export function getDepositById(id) {
  return id ? (depositsById.get(id) || null) : null;
}

export function addDepositToDB(dep) {
  db.deposits.unshift(dep);
  if (dep?.id) depositsById.set(dep.id, dep);
  if (dep?.user_id) {
    let list = depositsByUserId.get(dep.user_id);
    if (!list) { list = []; depositsByUserId.set(dep.user_id, list); }
    list.unshift(dep);
  }
}

export function getUserDeposits(userId, limit = 30) {
  const list = userId ? depositsByUserId.get(userId) : null;
  return list ? list.slice(0, limit) : [];
}

export function addTransactionToDB(tx) {
  db.transactions.unshift(tx);
  if (tx?.user_id) {
    let list = txByUserId.get(tx.user_id);
    if (!list) { list = []; txByUserId.set(tx.user_id, list); }
    list.unshift(tx);
  }
  trimTransactions();
}

export function getUserTransactions(userId, limit = 100) {
  const list = userId ? txByUserId.get(userId) : null;
  return list ? list.slice(0, limit) : [];
}

export function getSessionByToken(token) {
  return token ? (sessionsByToken.get(token) || null) : null;
}

export function addSession(session) {
  if (!session || !session.token) return;
  db.sessions.push(session);
  sessionsByToken.set(session.token, session);
}

export function removeSession(token) {
  if (!token || !sessionsByToken.has(token)) return false;
  sessionsByToken.delete(token);
  const idx = db.sessions.findIndex((s) => s.token === token);
  if (idx >= 0) db.sessions.splice(idx, 1);
  return true;
}

export function pruneExpiredSessions(nowMs = Date.now()) {
  const before = db.sessions.length;
  if (!before) return 0;
  let removed = 0;
  const kept = [];
  for (const s of db.sessions) {
    const exp = Date.parse(s?.expires_at || '');
    if (s && s.token && Number.isFinite(exp) && exp > nowMs) {
      kept.push(s);
    } else {
      if (s?.token) sessionsByToken.delete(s.token);
      removed++;
    }
  }
  if (removed > 0) {
    db.sessions = kept;
    sessionsPruned += removed;
  }
  return removed;
}

export function getGameById(id) {
  return id ? (gamesById.get(id) || null) : null;
}

export function addGameToDB(game) {
  db.games.push(game);
  if (game && game.id) gamesById.set(game.id, game);
}

export function removeGameFromDB(id) {
  const idx = db.games.findIndex((g) => g.id === id);
  if (idx < 0) return null;
  const [removed] = db.games.splice(idx, 1);
  gamesById.delete(id);
  return removed;
}

export function getOrderSnapshotById(id) {
  return id ? (ordersById.get(id) || null) : null;
}

export function storeStats() {
  return {
    db_bytes: lastDbBytes,
    disk_writes: diskWrites,
    disk_skipped: diskSkipped,
    remote_writes: remoteWrites,
    remote_skipped: remoteSkipped,
    sessions_pruned: sessionsPruned,
    shots_pruned: shotsPruned,
  };
}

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
  rebuildIndexes();
  pruneExpiredSessions();
  ordersRevision++;
  startMaintenanceTimer();
  pruneOldShots().catch(() => {});
  saveDB();
}

let saveTimer = null;
let dirty = false;
let lastSerialized = '';
let lastWrittenSerialized = '';
let lastRemoteSerialized = '';
let pendingDisk = null;
let diskSaving = false;
let diskPromise = Promise.resolve();
let remoteTimer = null;
let pendingRemote = null;
let remoteSaving = false;
let remotePromise = Promise.resolve();
let maintenanceTimer = null;

function startMaintenanceTimer() {
  if (maintenanceTimer) return;
  maintenanceTimer = setInterval(() => {
    const pruned = pruneExpiredSessions();
    if (pruned > 0) saveDB();
    pruneOldShots().catch(() => {});
  }, 15 * 60 * 1000);
  maintenanceTimer.unref?.();
}

export async function pruneOldShots() {
  let entries;
  try {
    entries = await fs.promises.readdir(shotsDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const files = [];
  const maxAgeMs = config.shotsMaxAgeHours * 3600 * 1000;
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(shotsDir, entry.name);
    try {
      const st = await fs.promises.stat(full);
      files.push({ full, mtimeMs: st.mtimeMs });
    } catch {}
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let removed = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (i >= config.shotsMaxFiles || (now - f.mtimeMs) > maxAgeMs) {
      try {
        await fs.promises.unlink(f.full);
        removed++;
      } catch {}
    }
  }
  if (removed > 0) shotsPruned += removed;
  return removed;
}

export function saveDB() {
  // Debounced async atomic write: immediate for first change, then coalesce bursts.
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
  }, config.diskSaveDebounceMs);
  saveTimer.unref?.();
}

export async function flushDB() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (remoteTimer) {
    clearTimeout(remoteTimer);
    remoteTimer = null;
  }
  dirty = false;
  writeNow({ flushRemote: true });
  try { await diskPromise; } catch {}
  try { await remotePromise; } catch {}
}

function scheduleDiskWrite(serialized) {
  if (serialized === lastWrittenSerialized && !diskSaving) {
    diskSkipped++;
    return;
  }
  pendingDisk = serialized;
  if (diskSaving) return;
  diskSaving = true;
  diskPromise = (async () => {
    try {
      while (pendingDisk !== null) {
        const text = pendingDisk;
        pendingDisk = null;
        if (text === lastWrittenSerialized) {
          diskSkipped++;
          continue;
        }
        try {
          await fs.promises.mkdir(config.dataDir, { recursive: true });
          const tmp = `${dbFile}.${process.pid}.tmp`;
          await fs.promises.writeFile(tmp, text);
          await fs.promises.rename(tmp, dbFile);
          lastWrittenSerialized = text;
          diskWrites++;
        } catch (err) {
          console.error('[store] failed to save db.json:', err.message);
        }
      }
    } finally {
      diskSaving = false;
    }
  })();
}

function drainRemote() {
  if (pendingRemote === null || remoteSaving) return;
  remoteSaving = true;
  remotePromise = (async () => {
    try {
      while (pendingRemote !== null) {
        const jsonText = pendingRemote;
        pendingRemote = null;
        if (jsonText === lastRemoteSerialized) {
          remoteSkipped++;
          continue;
        }
        const ok = await saveRemoteDB(jsonText);
        if (ok) {
          lastRemoteSerialized = jsonText;
          remoteWrites++;
        }
      }
    } finally {
      remoteSaving = false;
    }
  })();
}

function scheduleRemoteSave(serialized, immediate = false) {
  pendingRemote = serialized;
  if (immediate) {
    if (remoteTimer) {
      clearTimeout(remoteTimer);
      remoteTimer = null;
    }
    drainRemote();
    return;
  }
  if (remoteTimer || remoteSaving) return;
  remoteTimer = setTimeout(() => {
    remoteTimer = null;
    drainRemote();
  }, config.remoteSaveDebounceMs);
  remoteTimer.unref?.();
}

function writeNow({ flushRemote = false } = {}) {
  let serialized;
  try {
    serialized = JSON.stringify(db);
  } catch (err) {
    console.error('[store] failed to serialize DB:', err.message);
    return;
  }
  lastSerialized = serialized;
  lastDbBytes = Buffer.byteLength(serialized, 'utf8');
  scheduleDiskWrite(serialized);
  scheduleRemoteSave(serialized, flushRemote);
}

export function addOrderToDB(orderSnapshot) {
  const existing = ordersById.get(orderSnapshot.id);
  if (existing) {
    const idx = db.orders.indexOf(existing);
    if (idx >= 0) db.orders[idx] = orderSnapshot;
    else db.orders.unshift(orderSnapshot);
  } else {
    const idx = db.orders.findIndex((x) => x.id === orderSnapshot.id);
    if (idx >= 0) db.orders[idx] = orderSnapshot;
    else db.orders.unshift(orderSnapshot);
  }
  ordersById.set(orderSnapshot.id, orderSnapshot);
  if (db.orders.length > MAX_ORDERS) {
    for (let i = MAX_ORDERS; i < db.orders.length; i++) {
      const dropped = db.orders[i];
      if (dropped?.id) ordersById.delete(dropped.id);
    }
    db.orders.length = MAX_ORDERS;
  }
  ordersRevision++;
  saveDB();
}

export function trimTransactions() {
  if (db.transactions.length <= MAX_TRANSACTIONS) return;
  for (let i = MAX_TRANSACTIONS; i < db.transactions.length; i++) {
    const dropped = db.transactions[i];
    if (!dropped?.user_id) continue;
    const list = txByUserId.get(dropped.user_id);
    if (!list) continue;
    const pos = list.indexOf(dropped);
    if (pos >= 0) list.splice(pos, 1);
    if (!list.length) txByUserId.delete(dropped.user_id);
  }
  db.transactions.length = MAX_TRANSACTIONS;
}

export function shotsDirPath() {
  return shotsDir;
}
