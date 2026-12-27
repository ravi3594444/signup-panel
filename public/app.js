/* SignupPanel SPA — auth, orders, wallet, referrals, admin */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (paise) => '₹' + (Math.round(Number(paise) || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const moneySigned = (paise) => (Number(paise) > 0 ? '+' : '') + money(paise);
const fmtDate = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
};
const titleCase = (s) => String(s || '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/* Service logos: catalog logo if available, otherwise the site's favicon. */
function gameLogoUrl(g) {
  if (!g) return '';
  if (g.logo_url) return g.logo_url;
  const raw = g.url || '';
  try {
    const u = new URL(raw, location.origin);
    if (/^https?:$/.test(u.protocol) && !/^(127\.0\.0\.1|localhost)$/i.test(u.hostname)) {
      return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(u.hostname)}&sz=64`;
    }
  } catch {}
  return '';
}
function gameLogoHtml(g) {
  const url = gameLogoUrl(g);
  const initial = esc((g?.name || '?').trim().slice(0, 1).toUpperCase() || '?');
  const img = url
    ? `<img class="game-logo" src="${esc(url)}" alt="" width="28" height="28" loading="lazy" decoding="async" fetchpriority="low" referrerpolicy="no-referrer" onerror="this.classList.add('broken')">`
    : '';
  return `<span class="game-logo-wrap" aria-hidden="true">${img}<span class="game-logo-fallback">${initial}</span></span>`;
}

const state = {
  me: null,
  config: null,
  games: [],
  selectedGameId: null,
  ipMode: 'different',
  speed: 'medium',
  ordersScope: 'mine',
  currentOrderId: null,
  currentOrder: null,
  pollTimer: null,
  ordersPollTimer: null,
  orderStream: null,
  lastOrdersSig: '',
  lastOrderDetailSig: '',
  idemKey: null,
  lastFinalStatus: null,
};

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

async function api(path, { method = 'GET', body, signal } = {}) {
  const res = await fetch(path, {
    method,
    signal,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    const err = new Error(json?.error || `Request failed (HTTP ${res.status})`);
    err.status = res.status;
    err.data = json;
    if (res.status === 401 && json?.login_required && !path.startsWith('/api/auth/')) {
      showAuth();
    }
    throw err;
  }
  return json;
}

/* ------------------------------------------------------------------ */
/* UI helpers                                                          */
/* ------------------------------------------------------------------ */

function toast(msg, type = '') {
  const host = $('#toastHost');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transform = 'translateY(-6px)'; el.style.transition = 'all .25s'; }, 3200);
  setTimeout(() => el.remove(), 3600);
}

function showError(el, msg) {
  if (!el) return;
  if (msg) { el.textContent = msg; el.classList.remove('hidden'); }
  else { el.textContent = ''; el.classList.add('hidden'); }
}

function openModal({ title, body, confirmLabel = 'Confirm', onConfirm }) {
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = body;
  $('#modalConfirm').textContent = confirmLabel;
  showError($('#modalError'), '');
  $('#modalHost').classList.remove('hidden');
  const submit = async (e) => {
    e.preventDefault();
    showError($('#modalError'), '');
    $('#modalConfirm').disabled = true;
    try {
      const ok = await onConfirm();
      if (ok !== false) $('#modalHost').classList.add('hidden');
    } catch (err) {
      showError($('#modalError'), err.message);
    } finally {
      $('#modalConfirm').disabled = false;
    }
  };
  $('#modalForm').onsubmit = submit;
}
function closeModal() { $('#modalHost').classList.add('hidden'); $('#modalForm').onsubmit = null; }

/* ------------------------------------------------------------------ */
/* Auth screen                                                         */
/* ------------------------------------------------------------------ */

let registrationsOpen = true;

function showAuth(tab = 'login') {
  stopPolling();
  setWorkspaceMenu(false);
  $('#app').classList.add('hidden');
  $('#authScreen').classList.remove('hidden');
  switchAuthTab(tab);
  api('/api/config').then((cfg) => {
    const note = $('#regBonusNote');
    const form = $('#registerForm');
    registrationsOpen = cfg.registrations_open !== false;
    setAuthPending(form, form.getAttribute('aria-busy') === 'true');
    if (!registrationsOpen) {
      note.textContent = 'Account registration is currently closed.';
      return;
    }
    note.textContent = cfg.signup_bonus_paise > 0 ? `New accounts start with a ${money(cfg.signup_bonus_paise)} wallet credit.` : '';
  }).catch(() => {});
}

function switchAuthTab(tab, { focus = false } = {}) {
  const login = tab === 'login';
  $('#loginPanel').classList.toggle('hidden', !login);
  $('#registerPanel').classList.toggle('hidden', login);
  showError($('#loginError'), '');
  showError($('#regError'), '');
  if (focus) $(login ? '#loginHeading' : '#registerHeading').focus();
}

function setAuthPending(form, pending) {
  form.setAttribute('aria-busy', String(pending));
  form.querySelector('button[type=submit]').disabled = pending || (form.id === 'registerForm' && !registrationsOpen);
}

$('#tabLogin').addEventListener('click', () => switchAuthTab('login', { focus: true }));
$('#tabRegister').addEventListener('click', () => switchAuthTab('register', { focus: true }));

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  showError($('#loginError'), '');
  setAuthPending(form, true);
  try {
    await api('/api/auth/login', { method: 'POST', body: { username: $('#loginUser').value.trim(), password: $('#loginPass').value } });
    $('#loginPass').value = '';
    await boot();
  } catch (err) {
    showError($('#loginError'), err.message);
  } finally {
    setAuthPending(form, false);
  }
});

$('#registerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  showError($('#regError'), '');
  setAuthPending(form, true);
  try {
    await api('/api/auth/register', {
      method: 'POST',
      body: {
        username: $('#regUser').value.trim(),
        email: $('#regEmail').value.trim(),
        password: $('#regPass').value,
        referral_code: $('#regRef').value.trim(),
      },
    });
    $('#regPass').value = '';
    toast('Account created — welcome!', 'ok');
    await boot();
  } catch (err) {
    showError($('#regError'), err.message);
  } finally {
    setAuthPending(form, false);
  }
});

$('#logoutBtn').addEventListener('click', async () => {
  try { await api('/api/auth/logout', { method: 'POST', body: {} }); } catch {}
  state.me = null;
  showAuth();
});

/* ------------------------------------------------------------------ */
/* Boot + navigation                                                   */
/* ------------------------------------------------------------------ */

const VIEW_META = {
  'dashboard': ['Dashboard', '', loadMemberDashboard],
  'new': ['New Order', 'Create bulk accounts on any supported service', renderNewOrder],
  'orders': ['My Orders', 'Track live progress and download results'],
  'order': ['Order details', 'Live progress, results and logs'],
  'wallet': ['Wallet', 'Balance, deposits and transaction history', loadWallet],
  'account': ['Account', 'Profile, password, referrals and gift codes', loadAccount],
  'admin-dashboard': ['Admin dashboard', 'Accounts, payments and recent activity', loadAdminDashboard],
  'admin-games': ['Games & Pricing', 'Add or edit services, adapters and per-signup prices', loadAdminGames],
  'admin-orders': ['All Orders', 'Every order placed on the platform'],
  'admin-users': ['Users', 'Manage accounts, balances and roles', loadAdminUsers],
  'admin-deposits': ['Deposits', 'Approve or reject wallet top-up requests', loadAdminDeposits],
  'admin-gifts': ['Gift Codes', 'Create and manage redeemable wallet codes', loadAdminGifts],
  'admin-settings': ['Settings', 'Bonuses, deposits, integrations and ledger', loadAdminSettings],
};

const ORDER_TIMERS = new Map();
const workspaceMenu = $('#workspaceMenu');

function setWorkspaceMenu(open) {
  workspaceMenu.setAttribute('aria-expanded', String(open));
  $('#workspaceSidebar').classList.toggle('menu-open', open);
}

workspaceMenu.addEventListener('click', () => {
  setWorkspaceMenu(workspaceMenu.getAttribute('aria-expanded') !== 'true');
});

$('#workspaceSidebar').addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || workspaceMenu.getAttribute('aria-expanded') !== 'true') return;
  setWorkspaceMenu(false);
  workspaceMenu.focus();
});

function setActiveView(view) {
  $$('.nav-item, .member-dock a').forEach((item) => {
    const current = (item.dataset.view ?? item.hash.slice(1)) === view;
    item.classList.toggle('active', current);
    if (current) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
}

function stopPolling() {
  if (state.orderStream) { state.orderStream.close(); state.orderStream = null; }
  if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  if (state.ordersPollTimer) { clearInterval(state.ordersPollTimer); state.ordersPollTimer = null; }
}

function defaultView() {
  return state.me?.role === 'admin' ? 'new' : 'dashboard';
}

async function boot() {
  const [data, cfg] = await Promise.all([api('/api/auth/me'), api('/api/config')]);
  state.me = data.user;
  state.config = cfg;
  $('#authScreen').classList.add('hidden');
  $('#app').classList.remove('hidden');
  renderUserChip();
  $('#adminNav').classList.toggle('hidden', state.me.role !== 'admin');
  await loadGames();
  const initial = parseHash() || defaultView();
  navigate(initial, true);
}

function renderUserChip() {
  const u = state.me;
  if (!u) return;
  $('#userAvatar').textContent = (u.username || '?').slice(0, 1).toUpperCase();
  $('#userChipName').textContent = u.username;
  $('#userChipBal').textContent = money(u.balance_paise);
  $('#balanceChip').textContent = money(u.balance_paise);
  const cfg = state.config || {};
  const proxy = cfg.proxy || {};
  const proxyLabel = proxy.label || 'Residential';
  const proxyPaused = !proxy.configured && Boolean(proxy.available_provider);
  const proxyIsPool = proxy.provider === 'list' || proxy.provider === 'hybrid';
  const proxyCountry = proxy.country && proxy.country !== 'any' ? ` · ${proxy.country.toUpperCase()}` : '';
  const proxyLive = proxyIsPool && proxy.pool_alive !== undefined ? ` · ${proxy.pool_alive} live` : '';
  $('#proxyBadge').textContent = proxy.configured
    ? `Proxy: ${proxyLabel}${proxyIsPool ? proxyLive : proxyCountry} · on`
    : proxyPaused ? `Proxy: direct · ${proxyLabel} paused` : 'Proxy: direct (not configured)';
  const badges = [];
  badges.push(`<div class="side-badge"><span><span class="dot ${proxy.configured ? 'on' : ''}"></span>Proxy</span><b>${proxy.configured ? esc(proxyLabel) : proxyPaused ? 'Paused' : 'Direct'}</b></div>`);
  badges.push(`<div class="side-badge"><span><span class="dot ${cfg.two_captcha ? 'on' : ''}"></span>2Captcha</span><b>${cfg.two_captcha ? 'On' : 'Off'}</b></div>`);
  badges.push(`<div class="side-badge"><span><span class="dot on"></span>Workers</span><b>${cfg.concurrency || 2} parallel</b></div>`);
  $('#sideBadges').innerHTML = badges.join('');
}

async function refreshMe() {
  try {
    const data = await api('/api/auth/me');
    state.me = data.user;
    renderUserChip();
    updateSummary();
  } catch {}
}

function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  if (!h) return null;
  if (h.startsWith('order/')) return h;
  return h;
}

async function navigate(view, skipHash) {
  const depositHistory = view === 'wallet/deposits';
  if (depositHistory) view = 'wallet';
  const adminViews = Object.keys(VIEW_META).filter((v) => v.startsWith('admin-'));
  if (adminViews.includes(view) && state.me?.role !== 'admin') view = 'new';
  state.currentOrderId = null;
  stopPolling();
  for (const t of ORDER_TIMERS.values()) clearInterval(t);
  ORDER_TIMERS.clear();

  $$('.view').forEach((v) => v.classList.add('hidden'));
  if (!Object.hasOwn(VIEW_META, view)) view = 'new';
  // "All Orders" reuses the shared orders section with the scope set to "all".
  const sectionId = view === 'admin-orders' ? 'orders' : view;
  const section = $(`#view-${sectionId}`);
  if (section) section.classList.remove('hidden');

  setActiveView(view === 'order' ? (state.ordersScope === 'all' ? 'admin-orders' : 'orders') : view);
  const [title, subtitle, loadView] = VIEW_META[view];
  $('#viewTitle').textContent = title;
  $('#viewSub').textContent = subtitle;
  if (!skipHash) {
    const targetHash = depositHistory ? '#wallet/deposits' : `#${view}`;
    if (location.hash !== targetHash) history.replaceState(null, '', targetHash);
  }

  if (view === 'orders' || view === 'admin-orders') {
    state.ordersScope = view === 'admin-orders' ? 'all' : 'mine';
    renderOrdersView();
  } else loadView?.();

  if (depositHistory) {
    const heading = $('#walletDepositsHeading');
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: 'start' });
  }
}

window.addEventListener('hashchange', () => {
  if (!state.me) return;
  const h = parseHash() || defaultView();
  if (h.startsWith('order/')) openOrder(h.slice(6));
  else navigate(h, true);
});

$$('.nav-item').forEach((btn) => btn.addEventListener('click', () => {
  const target = `#${btn.dataset.view}`;
  if (workspaceMenu.getAttribute('aria-expanded') === 'true') {
    setWorkspaceMenu(false);
    const focusHeading = () => $('#viewTitle').focus();
    if (location.hash === target) focusHeading();
    else window.addEventListener('hashchange', focusHeading, { once: true });
  }
  location.hash = target;
}));

$('.member-dock').addEventListener('click', (event) => {
  const link = event.target.closest('a');
  if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

  const showHeading = () => {
    setWorkspaceMenu(false);
    window.scrollTo({ top: 0, behavior: 'instant' });
    $('#viewTitle').focus({ preventScroll: true });
  };

  if (location.hash === link.hash) showHeading();
  else window.addEventListener('hashchange', showHeading, { once: true });
});

document.addEventListener('click', (e) => {
  const goto = e.target.closest('[data-goto]');
  if (goto) { location.hash = `#${goto.dataset.goto}`; }
  const copy = e.target.closest('[data-copy]');
  if (copy) {
    const val = copy.dataset.copy || '';
    navigator.clipboard?.writeText(val).then(() => toast('Copied', 'ok')).catch(() => toast('Copy failed', 'err'));
  }
});

/* ------------------------------------------------------------------ */
/* New order                                                           */
/* ------------------------------------------------------------------ */

let gameCatalog = [];
const gameById = new Map();
let gameCatalogVersion = 0;
let gamePickerBuiltVersion = -1;
let lastPickerCurrentKey = '';

async function loadGames() {
  const data = await api('/api/games');
  gameCatalog = data.games || [];
  gameById.clear();
  for (const g of gameCatalog) {
    if (g?.id) gameById.set(g.id, g);
  }
  gameCatalogVersion++;
  lastPickerCurrentKey = '';
  populateGameSelect();
}

function gamePickerSetOpen(open) {
  const btn = $('#gamePickerBtn');
  const menu = $('#gamePickerMenu');
  menu.classList.toggle('hidden', !open);
  btn.setAttribute('aria-expanded', String(open));
  if (open && state.selectedGameId) {
    menu.querySelector(`.game-option[data-game-id="${CSS.escape(state.selectedGameId)}"]`)?.scrollIntoView({ block: 'nearest' });
  }
}

function renderGamePickerCurrent() {
  const g = selectedGame();
  const cur = $('#gamePickerCurrent');
  if (!cur) return;
  if (!g) {
    if (lastPickerCurrentKey === 'none') return;
    lastPickerCurrentKey = 'none';
    cur.innerHTML = '<span class="game-option-name">No services available</span>';
    return;
  }
  const key = `${g.id}|${g.name}|${g.category || ''}|${g.price_different_paise || 0}|${g.logo_url || ''}`;
  if (key === lastPickerCurrentKey) return;
  lastPickerCurrentKey = key;
  cur.innerHTML = `${gameLogoHtml(g)}<span class="game-option-text"><span class="game-option-name">${esc(g.name)}</span><span class="game-option-meta">${esc(g.category || 'General')} · ${money(g.price_different_paise)} / signup</span></span>`;
}

function syncGamePickerSelection() {
  $$('#gamePickerMenu .game-option').forEach((el) => {
    const active = el.dataset.gameId === state.selectedGameId;
    el.classList.toggle('active', active);
    el.setAttribute('aria-selected', String(active));
  });
  renderGamePickerCurrent();
}

function populateGameSelect() {
  const sel = $('#gameSelect');
  const prev = state.selectedGameId;
  sel.innerHTML = '';
  const menu = $('#gamePickerMenu');
  menu.innerHTML = '';
  const groups = new Map();
  for (const g of gameCatalog) {
    const cat = g.category || 'General';
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(g);
  }
  if (!gameCatalog.length) {
    state.selectedGameId = null;
    sel.innerHTML = '<option value="">No services available</option>';
    menu.innerHTML = '<div class="game-picker-empty">No services available</div>';
    gamePickerBuiltVersion = gameCatalogVersion;
    renderGamePickerCurrent();
    updateSummary();
    return;
  }
  const frag = document.createDocumentFragment();
  const menuFrag = document.createDocumentFragment();
  for (const [cat, list] of groups) {
    const og = document.createElement('optgroup');
    og.label = cat;
    const heading = document.createElement('div');
    heading.className = 'game-picker-group';
    heading.setAttribute('role', 'presentation');
    heading.textContent = cat;
    menuFrag.appendChild(heading);
    for (const g of list) {
      const opt = document.createElement('option');
      opt.value = g.id;
      opt.textContent = `${g.name} — ${money(g.price_different_paise)} / signup`;
      og.appendChild(opt);
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'game-option';
      item.setAttribute('role', 'option');
      item.dataset.gameId = g.id;
      item.setAttribute('aria-selected', 'false');
      item.innerHTML = `${gameLogoHtml(g)}<span class="game-option-text"><span class="game-option-name">${esc(g.name)}</span><span class="game-option-meta">${esc(g.category || 'General')} · ${money(g.price_different_paise)} different · ${money(g.price_same_paise)} same</span></span><span class="game-option-price">${money(g.price_different_paise)}</span>`;
      menuFrag.appendChild(item);
    }
    frag.appendChild(og);
  }
  sel.appendChild(frag);
  menu.appendChild(menuFrag);
  gamePickerBuiltVersion = gameCatalogVersion;
  state.selectedGameId = gameById.has(prev) ? prev : gameCatalog[0].id;
  sel.value = state.selectedGameId;
  syncGamePickerSelection();
  updateSummary();
}

function selectedGame() {
  return gameById.get(state.selectedGameId) || null;
}

function renderNewOrder() {
  if (gamePickerBuiltVersion !== gameCatalogVersion) populateGameSelect();
  else {
    syncGamePickerSelection();
    updateSummary();
  }
}

function estimateEta(qty, speed) {
  const perUnit = { fast: 10, medium: 24, slow: 48 }[speed] || 24;
  const parallel = Math.max(1, state.config?.concurrency || 2);
  const secs = Math.ceil(Math.max(1, qty) / parallel) * perUnit;
  if (secs < 60) return `~${secs}s`;
  return `~${Math.floor(secs / 60)}m ${secs % 60}s`;
}

function updateSummary() {
  const game = selectedGame();
  const qty = Math.max(1, Math.min(state.config?.max_quantity || 100, Math.floor(Number($('#quantity')?.value) || 1)));
  const ipMode = state.ipMode;
  const unit = game ? (ipMode === 'same' ? game.price_same_paise : game.price_different_paise) : 0;
  const total = unit * qty;

  $('#gameNotes').textContent = game ? (game.notes || '') : '';
  $('#inviteOpt').textContent = game?.invite_required ? '(required for this service)' : '(optional)';
  $('#priceDiffTag').textContent = game ? money(game.price_different_paise) : '';
  $('#priceSameTag').textContent = game ? money(game.price_same_paise) : '';
  $('#sumTarget').textContent = game ? game.name : '—';
  renderGamePickerCurrent();
  $('#sumInvite').textContent = $('#inviteCode').value.trim() || (game?.invite_required ? 'Required' : 'Not required');
  $('#sumIp').textContent = ipMode === 'same' ? 'Same IP for all' : 'Different IP each signup';
  $('#sumUnit').textContent = money(unit);
  $('#sumQty').textContent = String(qty);
  $('#sumTotal').textContent = money(total);
  const bal = state.me?.balance_paise || 0;
  $('#sumBal').textContent = money(bal);
  $('#sumSpeed').textContent = titleCase(state.speed);
  $('#sumEta').textContent = estimateEta(qty, state.speed);
  const px = state.config?.proxy || {};
  $('#sumProxy').textContent = px.configured
    ? (px.provider === 'list' || px.provider === 'hybrid'
      ? `${px.label || 'Free datacenter pool'}${px.pool_alive !== undefined ? ` (${px.pool_alive} live IPs)` : ''}`
      : `${px.label || 'Residential'} residential${px.country && px.country !== 'any' ? ' · ' + px.country.toUpperCase() : ''}`)
    : px.available_provider ? `Direct (${px.label} paused)` : 'Direct (proxy not configured)';
  $('#speedHint').textContent = `Delays between signups: ${ { slow: '16–32s', medium: '7–16s', fast: '2.5–6.5s' }[state.speed] }. Accounts are created in parallel up to ${state.config?.concurrency || 2} at a time.`;
  $('#qtyHint').textContent = `Signups run ${state.config?.concurrency || 2} at a time. Each account gets a random 10-digit mobile number and a random password.`;

  const affordable = total <= bal && !!game;
  $('#sumStatus').textContent = !game ? 'No service' : affordable ? 'Ready' : 'Low balance';
  $('#sumStatus').className = `pill ${affordable ? 'success' : 'neutral'}`;
  $('#startBtn').disabled = !game || !affordable;
  $('#sumNote').textContent = !game
    ? 'No enabled services are available right now.'
    : affordable
      ? 'Failed signups are refunded to your wallet automatically. Nothing runs until you click “Start order”.'
      : `You need ${money(total - bal)} more in your wallet. Add funds on the Wallet page or redeem a gift code.`;
}

function selectGame(id) {
  if (!gameCatalog.some((g) => g.id === id)) return;
  state.selectedGameId = id;
  state.idemKey = null;
  $('#gameSelect').value = id;
  syncGamePickerSelection();
  updateSummary();
  gamePickerSetOpen(false);
}
$('#gameSelect').addEventListener('change', (e) => selectGame(e.target.value));
$('#gamePickerBtn').addEventListener('click', () => gamePickerSetOpen($('#gamePickerMenu').classList.contains('hidden')));
$('#gamePickerBtn').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    gamePickerSetOpen(true);
    $('#gamePickerMenu .game-option.active')?.focus();
  } else if (e.key === 'Escape') gamePickerSetOpen(false);
});
$('#gamePickerMenu').addEventListener('click', (e) => {
  const opt = e.target.closest('.game-option[data-game-id]');
  if (!opt) return;
  selectGame(opt.dataset.gameId);
  $('#gamePickerBtn').focus();
});
$('#gamePickerMenu').addEventListener('keydown', (e) => {
  const opts = $$('#gamePickerMenu .game-option');
  const idx = opts.indexOf(document.activeElement);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const next = (idx + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length;
    opts[next]?.focus();
  } else if (e.key === 'Escape') { e.preventDefault(); gamePickerSetOpen(false); $('#gamePickerBtn').focus(); }
});
document.addEventListener('click', (e) => { if (!e.target.closest('#gamePicker')) gamePickerSetOpen(false); });
$('#inviteCode').addEventListener('input', () => updateSummary());
$('#ipChoices').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-ip]');
  if (!btn) return;
  state.ipMode = btn.dataset.ip;
  $$('#ipChoices .choice').forEach((b) => b.classList.toggle('active', b === btn));
  updateSummary();
});
$('#speedChoices').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-speed]');
  if (!btn) return;
  state.speed = btn.dataset.speed;
  $$('#speedChoices .seg').forEach((b) => b.classList.toggle('active', b === btn));
  updateSummary();
});
$('#qtyMinus').addEventListener('click', () => { const q = $('#quantity'); q.value = String(Math.max(1, (Number(q.value) || 1) - 1)); state.idemKey = null; updateSummary(); });
$('#qtyPlus').addEventListener('click', () => { const q = $('#quantity'); q.value = String(Math.min(state.config?.max_quantity || 100, (Number(q.value) || 1) + 1)); state.idemKey = null; updateSummary(); });
$('#quantity').addEventListener('input', () => { state.idemKey = null; updateSummary(); });
$('#quantity').addEventListener('blur', () => {
  const q = $('#quantity');
  const max = state.config?.max_quantity || 100;
  q.value = String(Math.max(1, Math.min(max, Math.floor(Number(q.value) || 1))));
  updateSummary();
});
$('#qtyQuick').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-qty]');
  if (!btn) return;
  $('#quantity').value = btn.dataset.qty;
  state.idemKey = null;
  updateSummary();
});

$('#startBtn').addEventListener('click', async () => {
  const game = selectedGame();
  if (!game) return toast('Select a service first.', 'err');
  const qty = Math.floor(Number($('#quantity').value) || 1);
  const invite = $('#inviteCode').value.trim();
  if (game.invite_required && !invite) return toast(`An invitation code is required for ${game.name}.`, 'err');
  if (!state.idemKey) state.idemKey = crypto.randomUUID();
  const btn = $('#startBtn');
  btn.disabled = true;
  try {
    const data = await api('/api/orders', {
      method: 'POST',
      body: {
        game_id: game.id,
        invite_code: invite,
        ip_mode: state.ipMode,
        speed: state.speed,
        quantity: qty,
        idempotency_key: state.idemKey,
      },
    });
    state.idemKey = null;
    await refreshMe();
    toast(`Order ${data.order.reference} created`, 'ok');
    location.hash = `#order/${data.order.id}`;
  } catch (err) {
    if (err.status >= 400 && err.status < 500) state.idemKey = null;
    toast(err.message, 'err');
    refreshMe();
  } finally {
    updateSummary();
  }
});

/* ------------------------------------------------------------------ */
/* Orders list                                                         */
/* ------------------------------------------------------------------ */

function renderOrdersView() {
  const isAdmin = state.me?.role === 'admin';
  $('#ordersTitle').textContent = state.ordersScope === 'all' ? 'All orders' : 'My orders';
  const tabs = $('#ordersScopeTabs');
  tabs.classList.toggle('hidden', !isAdmin);
  $$('#ordersScopeTabs button').forEach((b) => b.classList.toggle('active', b.dataset.scope === state.ordersScope));
  state.lastOrdersSig = '';
  loadOrders();
  if (state.ordersPollTimer) clearInterval(state.ordersPollTimer);
  state.ordersPollTimer = setInterval(() => {
    if (document.hidden) return;
    // "All Orders" reuses #view-orders with scope=all (there is no separate section).
    if (!$('#view-orders').classList.contains('hidden')) loadOrders();
  }, 3000);
}

$$('#ordersScopeTabs button').forEach((b) => b.addEventListener('click', () => {
  state.ordersScope = b.dataset.scope;
  renderOrdersView();
}));
$('#refreshOrders').addEventListener('click', loadOrders);

let ordersInFlight = false;
async function loadOrders() {
  if (ordersInFlight) return;
  ordersInFlight = true;
  try {
    const data = await api(`/api/orders${state.ordersScope === 'all' ? '?all=1' : ''}`);
    renderOrdersList(data.orders || []);
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'err');
  } finally {
    ordersInFlight = false;
  }
}

function statusPill(status) {
  const cls = ['queued', 'running', 'completed', 'failed', 'cancelled', 'otp_required'].includes(status) ? status : 'neutral';
  return `<span class="pill ${cls}">${esc(titleCase(status))}</span>`;
}

function renderOrdersList(orders) {
  const host = $('#ordersList');
  if (!orders.length) {
    if (state.lastOrdersSig === 'empty') return;
    state.lastOrdersSig = 'empty';
    host.innerHTML = '<div class="empty">No orders yet. Create one from the New Order page.</div>';
    return;
  }
  const showUser = state.ordersScope === 'all';
  const sig = `${showUser ? 'all' : 'mine'}|` + orders.map((o) => {
    const s = o.summary || {};
    return `${o.id}:${o.status}:${s.success ?? 0}:${s.failed ?? 0}:${s.otp_required ?? 0}:${o.refunded_paise || 0}`;
  }).join(';');
  if (sig === state.lastOrdersSig) return;
  state.lastOrdersSig = sig;
  host.innerHTML = orders.map((o) => {
    const s = o.summary || {};
    return `
      <div class="order-row" data-order="${esc(o.id)}" style="cursor:pointer">
        <div style="min-width:0">
          <div class="oname">${esc(o.target_name)} <span class="sub" style="font-weight:400">· ${esc(o.reference || '')}</span>${showUser ? ` <span class="sub" style="font-weight:400">· by ${esc(o.username || '—')}</span>` : ''}</div>
          <div class="ourl">${esc(o.target_url || '')} · ${esc(o.ip_mode === 'same' ? 'Same IP' : 'Different IP')} · ${esc(titleCase(o.speed))} · ${esc(o.quantity)} pcs · ${fmtDate(o.created_at)}</div>
        </div>
        <div class="ocount"><b>${s.success ?? 0}</b> ok · <i>${s.failed ?? 0}</i> fail${s.otp_required ? ` · <span style="color:var(--amber)">${s.otp_required}</span> otp` : ''}</div>
        <div class="ocount">${money(o.total_paise || 0)}${o.refunded_paise ? `<span class="sub"> · refunded ${money(o.refunded_paise)}</span>` : ''}</div>
        <div>${statusPill(o.status)}</div>
        <div class="order-actions-row"><span class="btn ghost sm">Open</span></div>
      </div>`;
  }).join('');
}

$('#ordersList').addEventListener('click', (e) => {
  const row = e.target.closest('.order-row[data-order]');
  if (row) location.hash = `#order/${row.dataset.order}`;
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden || !state.me) return;
  if (!$('#view-orders').classList.contains('hidden')) loadOrders();
  if (!$('#view-order').classList.contains('hidden') && state.currentOrderId && state.pollTimer) {
    fetchOrderOnce(state.currentOrderId);
  }
});

/* ------------------------------------------------------------------ */
/* Order detail                                                        */
/* ------------------------------------------------------------------ */

function stopOrderPoll() {
  if (state.orderStream) { state.orderStream.close(); state.orderStream = null; }
  if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
}

function startOrderPollingFallback(id) {
  if (state.pollTimer || state.currentOrderId !== id) return;
  state.pollTimer = setInterval(() => {
    if (document.hidden) return;
    fetchOrderOnce(id);
  }, 1500);
}

function applyOrderUpdate(o) {
  if (!o || state.currentOrderId !== o.id) return;
  state.currentOrder = o;
  renderOrderDetail(o);
  const active = ['queued', 'running'].includes(o.status);
  if (!active) {
    stopOrderPoll();
    if (state.lastFinalStatus !== o.status) {
      state.lastFinalStatus = o.status;
      refreshMe();
      if (o.status === 'completed') toast(`Order ${o.reference} completed — ${o.summary.success}/${o.summary.total} succeeded`, 'ok');
      else if (o.status === 'failed') toast(`Order ${o.reference} finished with no successful signups — charged amount refunded`, 'err');
      else if (o.status === 'cancelled') toast(`Order ${o.reference} cancelled`, '');
    }
  }
}

async function openOrder(id) {
  stopOrderPoll();
  state.currentOrderId = id;
  state.currentOrder = null;
  state.lastFinalStatus = null;
  state.lastOrderDetailSig = '';
  $$('.view').forEach((v) => v.classList.add('hidden'));
  $('#view-order').classList.remove('hidden');
  setActiveView(state.ordersScope === 'all' ? 'admin-orders' : 'orders');
  $('#viewTitle').textContent = 'Order details';
  $('#viewSub').textContent = 'Live progress, results and logs';
  if (location.hash !== `#order/${id}`) history.replaceState(null, '', `#order/${id}`);
  await fetchOrderOnce(id);
  if (state.currentOrderId !== id || !state.currentOrder) return;
  if (!['queued', 'running'].includes(state.currentOrder.status)) return;
  if (typeof EventSource !== 'undefined') {
    const es = new EventSource(`/api/orders/${encodeURIComponent(id)}/stream`);
    state.orderStream = es;
    es.addEventListener('order', (ev) => {
      if (state.orderStream !== es || state.currentOrderId !== id) return;
      try {
        const parsed = JSON.parse(ev.data);
        if (parsed?.order) applyOrderUpdate(parsed.order);
      } catch {}
    });
    es.onerror = () => {
      if (state.orderStream !== es) return;
      es.close();
      state.orderStream = null;
      if (state.currentOrderId === id && state.currentOrder && ['queued', 'running'].includes(state.currentOrder.status)) {
        startOrderPollingFallback(id);
      }
    };
  } else {
    startOrderPollingFallback(id);
  }
}

async function fetchOrderOnce(id) {
  if (state.currentOrderId !== id) return;
  try {
    const data = await api(`/api/orders/${id}`);
    applyOrderUpdate(data.order);
  } catch (err) {
    stopOrderPoll();
    toast(err.message, 'err');
    location.hash = '#orders';
  }
}

function renderOrderDetail(o) {
  const s = o.summary || {};
  const sig = `${o.id}|${o.status}|${s.done ?? 0}|${s.success ?? 0}|${s.failed ?? 0}|${s.otp_required ?? 0}|${o.refunded_paise || 0}|${(o.results || []).length}|${(o.logs || []).length}`;
  if (sig === state.lastOrderDetailSig) return;
  state.lastOrderDetailSig = sig;
  $('#odTitle').textContent = `${o.target_name} · ${o.reference}`;
  $('#odMeta').textContent = `Placed ${fmtDate(o.created_at)} by ${o.username || '—'} · ${o.quantity} pcs · ${o.ip_mode === 'same' ? 'Same IP' : 'Different IP'} · ${titleCase(o.speed)} · invite ${o.invite_code || '—'} · adapter ${o.adapter || 'browser'}`;
  const st = $('#odStatus');
  st.textContent = titleCase(o.status);
  st.className = `pill ${['queued', 'running', 'completed', 'failed', 'cancelled', 'otp_required'].includes(o.status) ? o.status : 'neutral'}`;
  $('#odCancel').classList.toggle('hidden', !['queued', 'running'].includes(o.status));
  $('#odCancel').onclick = async () => {
    if (!confirm('Cancel this order? Unfinished signups will be refunded.')) return;
    try { await api(`/api/orders/${o.id}/cancel`, { method: 'POST', body: {} }); toast('Cancelling order…', ''); fetchOrderOnce(o.id); } catch (err) { toast(err.message, 'err'); }
  };
  $('#odDownload').onclick = () => { window.location.href = `/api/orders/${o.id}/download`; };

  const pct = s.total ? Math.round((s.done / s.total) * 100) : 0;
  $('#odProgress').style.width = `${pct}%`;
  $('#odStats').innerHTML = [
    ['Total', s.total ?? 0, ''],
    ['Done', s.done ?? 0, 'blue'],
    ['Success', s.success ?? 0, 'green'],
    ['Failed', s.failed ?? 0, 'red'],
    ['OTP required', s.otp_required ?? 0, 'amber'],
    ['Pending', s.pending ?? 0, ''],
    ['Charged', money(o.total_paise || 0), ''],
    ['Refunded', money(o.refunded_paise || 0), 'green'],
    ['Success rate', s.done ? `${Math.round((s.success / s.done) * 100)}%` : '—', ''],
  ].map(([lbl, num, cls]) => `<div class="stat ${cls}"><div class="num">${esc(num)}</div><div class="lbl">${esc(lbl)}</div></div>`).join('');
  $('#odResultCount').textContent = `${(o.results || []).length} finished`;

  const rows = [...(o.results || [])].sort((a, b) => (a.index || 0) - (b.index || 0));
  const tbody = $('#odResults');
  $('#odEmpty').classList.toggle('hidden', rows.length > 0);
  tbody.innerHTML = rows.map((r) => {
    const ident = r.phone || r.email || '—';
    const status = r.status === 'success' ? 'success' : r.status === 'otp_required' ? 'otp_required' : 'failed';
    return `<tr>
      <td>${esc(r.index ?? '')}</td>
      <td class="mono">${esc(ident)}${r.phone ? `<button class="copy" data-copy="${esc(r.phone)}">Copy</button>` : ''}</td>
      <td class="mono">${esc(r.password || '—')}${r.password ? `<button class="copy" data-copy="${esc(r.password)}">Copy</button>` : ''}</td>
      <td class="mono">${esc(r.invite_code || '—')}</td>
      <td class="mono">${esc(r.uid || '—')}${r.nickname ? `<div class="sub">${esc(r.nickname)}</div>` : ''}</td>
      <td class="mono">${esc(r.ip || '—')}</td>
      <td><span class="pill ${status}">${esc(titleCase(r.status))}</span></td>
      <td class="detail">${esc(r.message || '')}${r.screenshot ? ` <a class="shot" href="${esc(r.screenshot)}" target="_blank" rel="noopener">screenshot</a>` : ''}</td>
      <td class="mono">${r.duration_ms ? `${(r.duration_ms / 1000).toFixed(1)}s` : '—'}</td>
    </tr>`;
  }).join('');

  const logs = o.logs || [];
  $('#odLog').textContent = logs.length ? logs.map((l) => `[${new Date(l.at).toLocaleTimeString('en-IN', { hour12: false })}] ${l.msg}`).join('\n') : 'Waiting for worker output…';
  const logEl = $('#odLog');
  logEl.scrollTop = logEl.scrollHeight;
}

$('#backToOrders').addEventListener('click', () => {
  location.hash = state.ordersScope === 'all' ? '#admin-orders' : '#orders';
});

/* ------------------------------------------------------------------ */
/* Member dashboard                                                   */
/* ------------------------------------------------------------------ */

let memberDashboardRequest = 0;
const TRANSACTION_LABELS = { deposit: 'Deposit', admin_credit: 'Admin credit', admin_debit: 'Admin debit', order_charge: 'Order payment', order_refund: 'Order refund', gift: 'Gift code', signup_bonus: 'Welcome bonus', referral_bonus: 'Referral bonus' };

async function loadMemberDashboard() {
  const user = state.me;
  const request = ++memberDashboardRequest;
  const balance = $('#memberBalance');
  const depositStatus = $('#memberDepositStatus');
  const status = $('#memberActivityStatus');
  const activity = $('#memberActivityList');
  const empty = $('#memberActivityEmpty');

  $('#memberName').textContent = user.username;
  $('#memberAvatar').textContent = user.username?.slice(0, 1).toUpperCase() || '?';
  balance.textContent = money(user.balance_paise);
  depositStatus.textContent = 'Loading history…';
  status.textContent = 'Loading wallet activity…';
  activity.classList.add('hidden');
  empty.classList.add('hidden');
  $('#memberHistory').classList.add('hidden');

  const { data, error } = await api('/api/wallet').then(data => ({ data }), error => ({ error }));
  if (request !== memberDashboardRequest || state.me?.id !== user.id) return;
  if (error) {
    depositStatus.textContent = 'History unavailable';
    status.textContent = error.status === 401 ? '' : 'Wallet activity is temporarily unavailable.';
    return;
  }
  const transactions = [...(data.transactions || [])].sort((a, b) => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0));
  balance.textContent = money(data.balance_paise ?? user.balance_paise);
  depositStatus.textContent = memberDepositLabel(data.deposits || []);
  renderMemberHistory(transactions);
  renderMemberActivity(transactions.slice(0, 5));
  activity.classList.toggle('hidden', transactions.length === 0);
  empty.classList.toggle('hidden', transactions.length > 0);
  status.textContent = '';
}

function memberDepositLabel(deposits) {
  const pending = deposits.filter(deposit => deposit.status === 'pending').length;
  if (pending) return `${pending} pending`;
  const [latest] = [...deposits].sort((a, b) => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0));
  return latest ? `${titleCase(latest.status)} · ${money(latest.amount_paise)}` : 'No deposit requests';
}

function renderMemberHistory(transactions) {
  const history = transactions.filter(entry => Number.isFinite(entry.balance_after_paise) && Number.isFinite(Date.parse(entry.created_at))).slice(0, 12).reverse();
  if (history.length < 2) return;

  const balances = history.map(entry => entry.balance_after_paise);
  const floor = Math.min(...balances);
  const ceiling = Math.max(...balances);
  const range = ceiling - floor;
  const points = history.map((entry, index) => ({
    x: 5 + 90 * index / (history.length - 1),
    y: range ? 12 + 74 * (ceiling - entry.balance_after_paise) / range : 50,
    date: new Date(entry.created_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }),
    dateTime: fmtDate(entry.created_at),
    balance: money(entry.balance_after_paise),
  }));
  const lastPoint = points[points.length - 1];
  const chart = $('#memberChartPlot');
  const coordinates = (list, offset = 0) => list.map(point => `${point.x}% ${point.y + offset}%`).join(', ');
  chart.style.setProperty('--history-area', `${coordinates(points)}, 95% 100%, 5% 100%`);
  chart.style.setProperty('--history-line', `${coordinates(points, -0.85)}, ${coordinates([...points].reverse(), 0.85)}`);
  $('#memberChartStart').textContent = points[0].date;
  $('#memberChartEnd').textContent = lastPoint.date;

  const scrub = $('#memberChartScrub');
  scrub.max = String(points.length - 1);
  scrub.value = scrub.max;
  scrub.oninput = () => {
    const point = points[scrub.valueAsNumber];
    chart.style.setProperty('--history-x', `${point.x}%`);
    chart.style.setProperty('--history-y', `${point.y}%`);
    $('#memberChartReadout').textContent = `${point.date} · ${point.balance}`;
    scrub.setAttribute('aria-valuetext', `${point.dateTime}, balance ${point.balance}`);
  };
  scrub.oninput();
  $('#memberHistory').classList.remove('hidden');
}

function renderMemberActivity(transactions) {
  $('#memberActivityList').innerHTML = transactions.map(transaction => {
    const credit = transaction.amount_paise >= 0;
    const direction = credit ? 'credit' : 'debit';
    const label = TRANSACTION_LABELS[transaction.type] || titleCase(transaction.type);
    return `<li><details class="member-transaction" name="member-activity">
      <summary>
        <span class="member-transaction-icon ${direction}" aria-hidden="true"></span>
        <span class="member-transaction-label"><strong>${esc(label)}</strong><span>${esc(fmtDate(transaction.created_at))}</span></span>
        <span class="member-transaction-amount ${direction}">${moneySigned(transaction.amount_paise)}</span>
        <span class="member-transaction-chevron" aria-hidden="true"></span>
      </summary>
      <dl class="member-transaction-detail">
        <div><dt>Balance after</dt><dd>${money(transaction.balance_after_paise)}</dd></div>
        ${transaction.note ? `<div><dt>Note</dt><dd>${esc(transaction.note)}</dd></div>` : ''}
      </dl>
    </details></li>`;
  }).join('');
}

/* ------------------------------------------------------------------ */
/* Wallet                                                             */
/* ------------------------------------------------------------------ */

async function loadWallet() {
  try {
    const data = await api('/api/wallet');
    $('#walBal').textContent = money(data.balance_paise);
    $('#walHint').textContent = `Minimum deposit ${money(data.min_deposit_paise)}. Failed signups are refunded automatically.`;
    $('#payNote').textContent = data.pay_note || 'Submit your UPI / bank transaction reference below. Your wallet is credited after the admin verifies the payment.';
    const qr = data.pay_qr || '';
    $('#payQrBox').classList.toggle('hidden', !qr);
    if (qr) $('#payQrImg').src = qr; else $('#payQrImg').removeAttribute('src');
    $('#depAmount').min = String(Math.ceil((data.min_deposit_paise || 100) / 100));
    $('#walMini').innerHTML = `
      <div class="wallet-mini-row"><span>Total credited (deposits + gifts)</span><b>${money((data.transactions || []).filter((t) => ['deposit', 'gift', 'admin_credit'].includes(t.type)).reduce((a, t) => a + Math.max(0, t.amount_paise), 0))}</b></div>
      <div class="wallet-mini-row"><span>Spent on orders (net)</span><b>${money(-(data.transactions || []).filter((t) => ['order_charge', 'order_refund'].includes(t.type)).reduce((a, t) => a + t.amount_paise, 0))}</b></div>`;
    renderDeposits(data.deposits || [], '#depTable', '#depEmpty', false);
    renderTransactions(data.transactions || [], '#txTable', '#txEmpty');
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'err');
  }
}

function renderDeposits(list, tableSel, emptySel, adminMode) {
  const tbl = $(tableSel);
  $(emptySel)?.classList.toggle('hidden', list.length > 0);
  if (!list.length) { tbl.innerHTML = ''; return; }
  tbl.innerHTML = `
    <thead><tr><th>Reference</th>${adminMode ? '<th>User</th>' : ''}<th>Amount</th><th>Method</th><th>UTR / txn ref</th><th>Status</th><th>Note</th><th>Submitted</th>${adminMode ? '<th>Actions</th>' : ''}</tr></thead>
    <tbody>${list.map((d) => `<tr>
      <td class="mono">${esc(d.reference)}</td>
      ${adminMode ? `<td>${esc(d.username || '—')}</td>` : ''}
      <td><b>${money(d.amount_paise)}</b></td>
      <td>${esc((d.method || 'upi').toUpperCase())}</td>
      <td class="mono">${esc(d.txn_reference || '')}</td>
      <td><span class="pill ${d.status === 'approved' ? 'success' : d.status === 'rejected' ? 'failed' : 'queued'}">${esc(titleCase(d.status))}</span></td>
      <td class="detail">${esc(d.note || '')}</td>
      <td class="mono">${fmtDate(d.created_at)}</td>
      ${adminMode ? `<td>${d.status === 'pending' ? `<div class="flex gap8"><button class="btn primary sm" data-dep-approve="${esc(d.id)}">Approve</button><button class="btn danger sm" data-dep-reject="${esc(d.id)}">Reject</button></div>` : `<span class="sub">${esc(d.reviewed_by || '')}</span>`}</td>` : ''}
    </tr>`).join('')}</tbody>`;
}

function renderTransactions(list, tableSel, emptySel) {
  const tbl = $(tableSel);
  $(emptySel)?.classList.toggle('hidden', list.length > 0);
  if (!list.length) { tbl.innerHTML = ''; return; }
  tbl.innerHTML = `
    <thead><tr><th>When</th><th>Type</th><th>Amount</th><th>Balance after</th><th>Note</th></tr></thead>
    <tbody>${list.map((t) => `<tr>
      <td class="mono">${fmtDate(t.created_at)}</td>
      <td>${esc(TRANSACTION_LABELS[t.type] || titleCase(t.type))}</td>
      <td style="color:${t.amount_paise >= 0 ? 'var(--green)' : 'var(--red)'};font-weight:700">${moneySigned(t.amount_paise)}</td>
      <td class="mono">${money(t.balance_after_paise)}</td>
      <td class="detail">${esc(t.note || '')}</td>
    </tr>`).join('')}</tbody>`;
}

$('#depositForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError($('#depError'), '');
  const amount = Math.round((Number($('#depAmount').value) || 0) * 100);
  const reference = $('#depRef').value.trim();
  if (amount <= 0) return showError($('#depError'), 'Enter a valid amount.');
  try {
    await api('/api/wallet/deposit', { method: 'POST', body: { amount_paise: amount, method: $('#depMethod').value, reference } });
    $('#depAmount').value = '';
    $('#depRef').value = '';
    toast('Deposit request submitted — awaiting admin approval', 'ok');
    loadWallet();
  } catch (err) {
    showError($('#depError'), err.message);
  }
});

/* ------------------------------------------------------------------ */
/* Account                                                            */
/* ------------------------------------------------------------------ */

async function loadAccount() {
  const u = state.me;
  $('#accUsername').textContent = u.username;
  $('#accRole').textContent = titleCase(u.role);
  $('#accEmail').textContent = u.email || '—';
  $('#accJoined').textContent = fmtDate(u.created_at);
  $('#accBalance').textContent = money(u.balance_paise);
  try {
    const ref = await api('/api/referrals');
    $('#refBonus').textContent = ref.bonus_paise > 0 ? `${money(ref.bonus_paise)} per friend` : '';
    $('#refCode').textContent = ref.code || '—';
    $('#refLink').textContent = `${location.origin}/?ref=${ref.code}`;
    $('#refCount').textContent = String(ref.referred_count || 0);
    $('#refEarn').textContent = money(ref.earnings_paise || 0);
    $('#refList').innerHTML = (ref.referred || []).map((r) => `<div class="ref-item"><span>${esc(r.username)}</span><span class="sub">${fmtDate(r.created_at)}</span></div>`).join('');
  } catch {}
}

$('#copyRefBtn').addEventListener('click', () => { navigator.clipboard?.writeText($('#refCode').textContent).then(() => toast('Referral code copied', 'ok')); });
$('#copyRefLinkBtn').addEventListener('click', () => { navigator.clipboard?.writeText($('#refLink').textContent).then(() => toast('Referral link copied', 'ok')); });

$('#passwordForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError($('#pwError'), '');
  try {
    await api('/api/auth/password', { method: 'POST', body: { current: $('#pwCur').value, next: $('#pwNew').value } });
    $('#pwCur').value = '';
    $('#pwNew').value = '';
    toast('Password updated', 'ok');
  } catch (err) {
    showError($('#pwError'), err.message);
  }
});

$('#giftForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError($('#giftError'), '');
  try {
    const data = await api('/api/gift/redeem', { method: 'POST', body: { code: $('#giftCode').value.trim() } });
    $('#giftCode').value = '';
    toast(`Gift code redeemed — ${money(data.credit_paise)} added`, 'ok');
    await refreshMe();
    loadAccount();
  } catch (err) {
    showError($('#giftError'), err.message);
  }
});

/* ------------------------------------------------------------------ */
/* Admin — dashboard                                                  */
/* ------------------------------------------------------------------ */

async function loadAdminDashboard() {
  const status = $('#dashStatus');
  status.textContent = 'Loading dashboard…';
  try {
    const d = await api('/api/admin/stats');
    const metric = ([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
    $('#dashFinance').innerHTML = [
      ['Revenue', money(d.revenue_paise)],
      ['Wallet liability', money(d.wallet_liability_paise)],
      ['Registered users', d.users],
      ['Pending deposits', `${d.pending_deposits.count} · ${money(d.pending_deposits.amount_paise)}`],
    ].map(metric).join('');
    $('#dashStats').innerHTML = [
      ['Total orders', d.orders_total],
      ['Orders today', d.orders_today],
      ['Active orders', d.active_orders],
      ['Successful signups', d.signups_success],
      ['Failed signups', d.signups_failed],
      ['Success rate', d.success_rate === null ? '—' : `${d.success_rate}%`],
    ].map(metric).join('');
    $('#dashOrders').innerHTML = `
      <thead><tr><th>Reference</th><th>User</th><th>Service</th><th>Qty</th><th>Status</th><th>Total</th><th>When</th></tr></thead>
      <tbody>${(d.recent_orders || []).map((o) => `<tr data-order="${esc(o.id)}" style="cursor:pointer">
        <td class="mono">${esc(o.reference)}</td><td>${esc(o.username || '—')}</td><td>${esc(o.target_name)}</td><td>${esc(o.quantity)}</td>
        <td>${statusPill(o.status)}</td><td>${money(o.total_paise)}</td><td class="mono">${fmtDate(o.created_at)}</td>
      </tr>`).join('') || '<tr><td colspan="7" class="empty">No orders yet.</td></tr>'}</tbody>`;
    $('#dashOrders').onclick = (e) => { const tr = e.target.closest('[data-order]'); if (tr) location.hash = `#order/${tr.dataset.order}`; };
    $('#dashGames').innerHTML = `
      <thead><tr><th>Service</th><th>Adapter</th><th>Orders</th><th>Success</th><th>Failed</th><th>Success rate</th></tr></thead>
      <tbody>${(d.games || []).map((g) => `<tr><td>${esc(g.name)}${g.enabled ? '' : ' <span class="sub">(disabled)</span>'}</td><td>${esc(g.adapter)}</td><td>${g.orders}</td><td style="color:var(--green)">${g.success}</td><td style="color:var(--red)">${g.failed}</td><td>${g.success_rate === null ? '—' : g.success_rate + '%'}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">No services yet.</td></tr>'}</tbody>`;
    status.textContent = '';
  } catch (err) {
    status.textContent = err.status === 401 ? '' : err.message;
  }
}

/* ------------------------------------------------------------------ */
/* Admin — games                                                      */
/* ------------------------------------------------------------------ */

let adminGames = [];

async function loadAdminGames() {
  try {
    const data = await api('/api/admin/games');
    adminGames = data.games || [];
    renderAdminGames();
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'err');
  }
}

function renderAdminGames() {
  const tbl = $('#gamesTable');
  if (!adminGames.length) { tbl.innerHTML = '<tbody><tr><td class="empty">No services yet.</td></tr></tbody>'; return; }
  tbl.innerHTML = `
    <thead><tr><th>Service</th><th>Category</th><th>URL</th><th>Adapter</th><th>Price (diff / same)</th><th>Invite</th><th>Enabled</th><th>Orders</th><th>Success rate</th><th>Actions</th></tr></thead>
    <tbody>${adminGames.map((g) => `<tr>
      <td><div class="game-cell">${gameLogoHtml(g)}<div><b>${esc(g.name)}</b>${g.builtIn ? ' <span class="pill neutral">built-in</span>' : ''}</div></div></td>
      <td>${esc(g.category || '')}</td>
      <td class="mono" style="max-width:220px;overflow:hidden;text-overflow:ellipsis">${esc(g.url)}</td>
      <td class="mono">${esc(g.adapter || 'browser')}</td>
      <td class="mono">${money(g.price_different_paise)} / ${money(g.price_same_paise)}</td>
      <td>${g.invite_required ? 'Required' : 'Optional'}</td>
      <td><span class="pill ${g.enabled !== false ? 'success' : 'failed'}">${g.enabled !== false ? 'Enabled' : 'Disabled'}</span></td>
      <td>${g.stats?.orders ?? 0}</td>
      <td>${g.stats && (g.stats.success + g.stats.failed) > 0 ? Math.round((g.stats.success / (g.stats.success + g.stats.failed)) * 100) + '%' : '—'}</td>
      <td><div class="flex gap8"><button class="btn ghost sm" data-game-edit="${esc(g.id)}">Edit</button><button class="btn ghost sm" data-game-toggle="${esc(g.id)}">${g.enabled !== false ? 'Disable' : 'Enable'}</button>${g.builtIn ? '' : `<button class="btn danger sm" data-game-del="${esc(g.id)}">Delete</button>`}</div></td>
    </tr>`).join('')}</tbody>`;
}

$('#gamesTable').addEventListener('click', async (e) => {
  const editBtn = e.target.closest('[data-game-edit]');
  if (editBtn) {
    const g = adminGames.find((x) => x.id === editBtn.dataset.gameEdit);
    if (g) openGameForm(g);
    return;
  }
  const toggleBtn = e.target.closest('[data-game-toggle]');
  if (toggleBtn) {
    const g = adminGames.find((x) => x.id === toggleBtn.dataset.gameToggle);
    if (!g) return;
    try { await api(`/api/admin/games/${g.id}`, { method: 'PUT', body: { enabled: !(g.enabled !== false) } }); loadAdminGames(); } catch (err) { toast(err.message, 'err'); }
    return;
  }
  const delBtn = e.target.closest('[data-game-del]');
  if (delBtn) {
    if (!confirm('Delete this service?')) return;
    try { await api(`/api/admin/games/${delBtn.dataset.gameDel}`, { method: 'DELETE' }); toast('Service deleted', 'ok'); loadAdminGames(); } catch (err) { toast(err.message, 'err'); }
  }
});

function openGameForm(game) {
  const form = $('#gameForm');
  form.classList.remove('hidden');
  $('#gameFormTitle').textContent = game ? `Edit service — ${game.name}` : 'Add service';
  $('#gfId').value = game?.id || '';
  $('#gfName').value = game?.name || '';
  $('#gfCategory').value = game?.category || '';
  $('#gfUrl').value = game?.url || '';
  $('#gfSignup').value = game?.signup_url || '';
  $('#gfAdapter').value = game?.adapter || 'browser';
  $('#gfApiOrigin').value = game?.api_origin || '';
  $('#gfLogo').value = game?.logo_url || '';
  $('#gfPriceDiff').value = game ? (game.price_different_paise / 100).toFixed(2).replace(/\.00$/, '') : '2';
  $('#gfPriceSame').value = game ? (game.price_same_paise / 100).toFixed(2).replace(/\.00$/, '') : '1.5';
  $('#gfNotes').value = game?.notes || '';
  $('#gfInvite').checked = game ? !!game.invite_required : true;
  $('#gfEnabled').checked = game ? game.enabled !== false : true;
  showError($('#gfError'), '');
  form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

$('#gameFormToggle').addEventListener('click', () => openGameForm(null));
$('#gfCancel').addEventListener('click', () => { $('#gameForm').classList.add('hidden'); showError($('#gfError'), ''); });

$('#gameForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError($('#gfError'), '');
  const id = $('#gfId').value;
  const payload = {
    name: $('#gfName').value.trim(),
    category: $('#gfCategory').value.trim() || 'General',
    url: $('#gfUrl').value.trim(),
    signup_url: $('#gfSignup').value.trim(),
    adapter: $('#gfAdapter').value,
    api_origin: $('#gfApiOrigin').value.trim(),
    logo_url: $('#gfLogo').value.trim(),
    price_different_paise: Math.round((Number($('#gfPriceDiff').value) || 0) * 100),
    price_same_paise: Math.round((Number($('#gfPriceSame').value) || 0) * 100),
    notes: $('#gfNotes').value.trim(),
    invite_required: $('#gfInvite').checked,
    enabled: $('#gfEnabled').checked,
  };
  try {
    if (id) await api(`/api/admin/games/${id}`, { method: 'PUT', body: payload });
    else await api('/api/admin/games', { method: 'POST', body: payload });
    toast(id ? 'Service updated' : 'Service added', 'ok');
    $('#gameForm').classList.add('hidden');
    await loadAdminGames();
    await loadGames();
  } catch (err) {
    showError($('#gfError'), err.message);
  }
});

/* ------------------------------------------------------------------ */
/* Admin — users                                                      */
/* ------------------------------------------------------------------ */

let userSearchTimer = null;
let adminUsersCache = [];
let adminUsersAbort = null;

async function loadAdminUsers() {
  if (adminUsersAbort) adminUsersAbort.abort();
  const controller = new AbortController();
  adminUsersAbort = controller;
  try {
    const q = $('#userSearch').value.trim();
    const data = await api(`/api/admin/users${q ? `?q=${encodeURIComponent(q)}` : ''}`, { signal: controller.signal });
    if (adminUsersAbort !== controller) return;
    adminUsersCache = data.users || [];
    renderAdminUsers(adminUsersCache);
  } catch (err) {
    if (err.name === 'AbortError') return;
    if (err.status !== 401) toast(err.message, 'err');
  } finally {
    if (adminUsersAbort === controller) adminUsersAbort = null;
  }
}

$('#userSearch').addEventListener('input', () => {
  clearTimeout(userSearchTimer);
  userSearchTimer = setTimeout(loadAdminUsers, 250);
});

function renderAdminUsers(users) {
  const tbl = $('#usersTable');
  if (!users.length) { tbl.innerHTML = '<tbody><tr><td class="empty">No users found.</td></tr></tbody>'; return; }
  tbl.innerHTML = `
    <thead><tr><th>Username</th><th>Email</th><th>Role</th><th>Balance</th><th>Orders</th><th>Referral code</th><th>Joined</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>${users.map((u) => `<tr>
      <td><b>${esc(u.username)}</b></td><td>${esc(u.email || '—')}</td>
      <td><span class="pill ${u.role === 'admin' ? 'success' : 'neutral'}">${esc(titleCase(u.role))}</span></td>
      <td class="mono">${money(u.balance_paise)}</td><td>${u.orders_count}</td><td class="mono">${esc(u.referral_code || '')}</td>
      <td class="mono">${fmtDate(u.created_at)}</td>
      <td><span class="pill ${u.disabled ? 'failed' : 'success'}">${u.disabled ? 'Disabled' : 'Active'}</span></td>
      <td><div class="flex gap8">
        <button class="btn ghost sm" data-user-credit="${esc(u.id)}">Credit / debit</button>
        <button class="btn ghost sm" data-user-role="${esc(u.id)}">${u.role === 'admin' ? 'Make user' : 'Make admin'}</button>
        <button class="btn ghost sm" data-user-toggle="${esc(u.id)}">${u.disabled ? 'Enable' : 'Disable'}</button>
      </div></td>
    </tr>`).join('')}</tbody>`;
}

$('#usersTable').addEventListener('click', async (e) => {
  const find = (id) => adminUsersCache.find((x) => x.id === id);
  const creditBtn = e.target.closest('[data-user-credit]');
  if (creditBtn) {
    const u = find(creditBtn.dataset.userCredit);
    if (!u) return;
    openModal({
      title: `Adjust balance — ${u.username}`,
      body: `<p class="sub" style="margin-bottom:12px">Current balance: <b>${money(u.balance_paise)}</b>. Use a positive amount to credit, negative to debit.</p>
        <div class="field"><label for="mcAmount">Amount (₹)</label><input id="mcAmount" type="number" step="0.01" placeholder="e.g. 50 or -20" required></div>
        <div class="field"><label for="mcNote">Note <span class="opt">(optional)</span></label><input id="mcNote" type="text" maxlength="160" placeholder="Reason for the adjustment"></div>`,
      confirmLabel: 'Apply',
      onConfirm: async () => {
        const amount = Math.round((Number($('#mcAmount').value) || 0) * 100);
        if (!amount) throw new Error('Enter a non-zero amount.');
        await api(`/api/admin/users/${u.id}/credit`, { method: 'POST', body: { amount_paise: amount, note: $('#mcNote').value.trim() } });
        toast('Balance updated', 'ok');
        loadAdminUsers();
      },
    });
    return;
  }
  const roleBtn = e.target.closest('[data-user-role]');
  if (roleBtn) {
    const u = find(roleBtn.dataset.userRole);
    if (!u) return;
    try { await api(`/api/admin/users/${u.id}/role`, { method: 'POST', body: { role: u.role === 'admin' ? 'user' : 'admin' } }); loadAdminUsers(); } catch (err) { toast(err.message, 'err'); }
    return;
  }
  const toggleBtn = e.target.closest('[data-user-toggle]');
  if (toggleBtn) {
    const u = find(toggleBtn.dataset.userToggle);
    if (!u) return;
    try { await api(`/api/admin/users/${u.id}/toggle`, { method: 'POST', body: {} }); loadAdminUsers(); } catch (err) { toast(err.message, 'err'); }
  }
});

/* ------------------------------------------------------------------ */
/* Admin — deposits                                                   */
/* ------------------------------------------------------------------ */

async function loadAdminDeposits() {
  try {
    const data = await api('/api/admin/deposits');
    renderDeposits(data.deposits || [], '#adminDepTable', '#adminDepEmpty', true);
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'err');
  }
}

$('#adminDepTable').addEventListener('click', (e) => {
  const approveBtn = e.target.closest('[data-dep-approve]');
  if (approveBtn) return reviewDeposit(approveBtn.dataset.depApprove, 'approve');
  const rejectBtn = e.target.closest('[data-dep-reject]');
  if (rejectBtn) return reviewDeposit(rejectBtn.dataset.depReject, 'reject');
});

function reviewDeposit(id, action) {
  if (action === 'approve') {
    if (!confirm('Approve this deposit and credit the user wallet?')) return;
    api(`/api/admin/deposits/${id}/approve`, { method: 'POST', body: {} })
      .then(() => { toast('Deposit approved and wallet credited', 'ok'); loadAdminDeposits(); })
      .catch((err) => toast(err.message, 'err'));
  } else {
    openModal({
      title: 'Reject deposit',
      body: `<div class="field"><label for="mcReason">Reason <span class="opt">(optional)</span></label><input id="mcReason" type="text" maxlength="160" placeholder="e.g. UTR not found"></div>`,
      confirmLabel: 'Reject deposit',
      onConfirm: async () => {
        await api(`/api/admin/deposits/${id}/reject`, { method: 'POST', body: { reason: $('#mcReason').value.trim() } });
        toast('Deposit rejected', 'ok');
        loadAdminDeposits();
      },
    });
  }
}

/* ------------------------------------------------------------------ */
/* Admin — gift codes                                                 */
/* ------------------------------------------------------------------ */

async function loadAdminGifts() {
  try {
    const data = await api('/api/admin/gift-codes');
    renderAdminGifts(data.gift_codes || []);
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'err');
  }
}

function renderAdminGifts(list) {
  const tbl = $('#giftTable');
  $('#giftEmpty').classList.toggle('hidden', list.length > 0);
  if (!list.length) { tbl.innerHTML = ''; return; }
  tbl.innerHTML = `
    <thead><tr><th>Code</th><th>Amount</th><th>Claims</th><th>Status</th><th>Created</th><th></th></tr></thead>
    <tbody>${list.map((g) => `<tr>
      <td class="mono"><b>${esc(g.code)}</b><button class="copy" data-copy="${esc(g.code)}">Copy</button></td>
      <td>${money(g.amount_paise)}</td>
      <td>${(g.claims || []).length} / ${g.max_claims}</td>
      <td><span class="pill ${g.active !== false ? 'success' : 'failed'}">${g.active !== false ? 'Active' : 'Inactive'}</span></td>
      <td class="mono">${fmtDate(g.created_at)}</td>
      <td><button class="btn danger sm" data-gift-del="${esc(g.id)}">Delete</button></td>
    </tr>`).join('')}</tbody>`;
}

$('#giftTable').addEventListener('click', async (e) => {
  const delBtn = e.target.closest('[data-gift-del]');
  if (!delBtn) return;
  if (!confirm('Delete this gift code?')) return;
  try { await api(`/api/admin/gift-codes/${delBtn.dataset.giftDel}`, { method: 'DELETE' }); toast('Gift code deleted', 'ok'); loadAdminGifts(); } catch (err) { toast(err.message, 'err'); }
});

$('#giftCreateForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError($('#gcError'), '');
  try {
    const data = await api('/api/admin/gift-codes', {
      method: 'POST',
      body: {
        amount_paise: Math.round((Number($('#gcAmount').value) || 0) * 100),
        max_claims: Number($('#gcMax').value) || 1,
        code: $('#gcCode').value.trim(),
      },
    });
    $('#gcAmount').value = '';
    $('#gcCode').value = '';
    toast(`Gift code ${data.gift_code.code} created`, 'ok');
    loadAdminGifts();
  } catch (err) {
    showError($('#gcError'), err.message);
  }
});

/* ------------------------------------------------------------------ */
/* Admin — settings                                                   */
/* ------------------------------------------------------------------ */

async function loadAdminSettings() {
  try {
    const [data, txs] = await Promise.all([api('/api/admin/settings'), api('/api/admin/transactions')]);
    const s = data.settings;
    const i = data.integrations;
    $('#stSignupBonus').value = (s.signup_bonus_paise / 100).toString();
    $('#stRefBonus').value = (s.referral_bonus_paise / 100).toString();
    $('#stMinDep').value = (s.min_deposit_paise / 100).toString();
    $('#stPayNote').value = s.pay_note || '';
    adminPayQr = s.pay_qr || '';
    $('#stPayQrUrl').value = /^https?:\/\//i.test(adminPayQr) ? adminPayQr : '';
    $('#stPayQrFile').value = '';
    showError($('#stPayQrError'), '');
    renderAdminPayQr();
    $('#stRegOpen').checked = s.registrations_open !== false;
    $('#stWorkers').value = String(i.concurrency || s.worker_concurrency || 2);
    $('#stBrowserLight').checked = s.browser_light !== false;
    $('#stBrowserFast').checked = s.browser_fast !== false;
    $('#stBrowserCache').checked = s.browser_cache !== false;
    const pc = data.proxy_config || {};
    if ($('#stProxyProvider')) {
      $('#stProxyProvider').value = pc.provider || 'auto';
      $('#stProxymaKey').value = '';
      $('#stScrapeopsKey').value = '';
      $('#stDecodoUser').value = '';
      $('#stDecodoPass').value = '';
      $('#stProxymaKeyState').textContent = pc.proxyma_key_set ? `(saved ${pc.proxyma_api_key} — leave blank to keep)` : '(not set)';
      if ($('#stProxymaCountry')) $('#stProxymaCountry').value = (pc.proxyma_country && pc.proxyma_country !== 'ANY') ? 'IN' : 'ANY';
      $('#stScrapeopsKeyState').textContent = pc.scrapeops_key_set ? `(saved ${pc.scrapeops_api_key} — leave blank to keep)` : '(not set)';
      $('#stDecodoState').textContent = pc.decodo_key_set ? `(saved ${pc.decodo_username} — leave blank to keep)` : '(not set)';
    }
    const dbInfo = i.database || {};
    const dbText = dbInfo.configured
      ? `${titleCase(dbInfo.backend)} (${esc(dbInfo.table || 'panel_store')}) · connected`
      : 'Local JSON file only — set DATABASE_URL (Supabase/Neon) or SUPABASE_URL + key to persist';
    const px = i.proxy || {};
    let pxText;
    if (px.configured && (px.provider === 'list' || px.provider === 'hybrid')) {
      pxText = `${esc(px.label || 'Free datacenter pool')} · ${esc(px.pool_alive ?? 0)} alive / ${esc(px.pool_tested ?? 0)} tested${px.pool_last_refresh_at ? ' · refreshed ' + esc(new Date(px.pool_last_refresh_at).toLocaleTimeString()) : ''}${px.country && px.country !== 'any' ? ` · ${esc(px.country.toUpperCase())} only` : ''}`;
    } else if (px.configured) {
      pxText = `${esc(px.label || 'Residential')} · ${esc(px.host)}:${esc(px.port)} · ${esc((px.country || 'any').toUpperCase())}`;
    } else if (px.available_provider) {
      pxText = `Paused · ${esc(px.label || 'Residential')} credentials saved (PROXY_ENABLED=false → direct)`;
    } else pxText = 'Not configured (direct)';
    $('#integrationsList').innerHTML = `
      <div><span>Residential proxy</span><b style="color:${px.configured ? 'var(--green)' : px.available_provider ? 'var(--amber)' : 'var(--red)'}">${pxText}</b></div>
      <div><span>Database</span><b style="color:${dbInfo.configured ? 'var(--green)' : 'var(--amber)'}">${dbText}</b></div>
      <div><span>2Captcha fallback</span><b style="color:${i.two_captcha ? 'var(--green)' : 'var(--muted)'}">${i.two_captcha ? 'Configured' : 'Not configured'}</b></div>
      <div><span>Worker concurrency</span><b>${esc(i.concurrency)}</b></div>
      <div><span>Max quantity / order</span><b>${esc(i.max_quantity)}</b></div>
      <div><span>Browser asset cache</span><b style="color:${i.cache && i.cache.enabled ? 'var(--green)' : 'var(--muted)'}">${i.cache && i.cache.enabled ? `${esc(i.cache.entries)} file(s) · ${esc(i.cache.disk_mb)} MB cached (max ${esc(i.cache.max_mb)} MB)` : 'Off'}</b></div>`;
    renderTransactions(txs.transactions || [], '#adminTxTable', null);
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'err');
  }
}

$('#settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showError($('#stError'), '');
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: {
        signup_bonus_paise: Math.round((Number($('#stSignupBonus').value) || 0) * 100),
        referral_bonus_paise: Math.round((Number($('#stRefBonus').value) || 0) * 100),
        min_deposit_paise: Math.round((Number($('#stMinDep').value) || 0) * 100),
        pay_note: $('#stPayNote').value.trim(),
        pay_qr: $('#stPayQrUrl').value.trim() || adminPayQr || '',
        registrations_open: $('#stRegOpen').checked,
        worker_concurrency: Math.round(Number($('#stWorkers').value) || 0) || undefined,
        browser_light: $('#stBrowserLight').checked,
        browser_fast: $('#stBrowserFast').checked,
        browser_cache: $('#stBrowserCache').checked,
        proxy_settings: $('#stProxyProvider') ? {
          provider: $('#stProxyProvider').value,
          ...($('#stProxymaCountry') ? { proxyma_country: $('#stProxymaCountry').value } : {}),
          ...(($('#stProxymaKey').value || '').trim() ? { proxyma_api_key: $('#stProxymaKey').value.trim() } : {}),
          ...(($('#stScrapeopsKey').value || '').trim() ? { scrapeops_api_key: $('#stScrapeopsKey').value.trim() } : {}),
          ...(($('#stDecodoUser').value || '').trim() ? { decodo_username: $('#stDecodoUser').value.trim() } : {}),
          ...(($('#stDecodoPass').value || '').trim() ? { decodo_password: $('#stDecodoPass').value.trim() } : {}),
        } : undefined,
      },
    });
    state.config = await api('/api/config');
    renderUserChip();
    await loadAdminSettings();
    toast('Settings saved', 'ok');
  } catch (err) {
    showError($('#stError'), err.message);
  }
});

let adminPayQr = '';
function renderAdminPayQr() {
  const preview = $('#stPayQrPreview');
  const val = $('#stPayQrUrl').value.trim() || adminPayQr || '';
  if (val) { preview.src = val; preview.classList.remove('hidden'); }
  else { preview.removeAttribute('src'); preview.classList.add('hidden'); }
}
function resizeQrFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the image file.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('That file is not a valid image.'));
      img.onload = () => {
        const max = 480;
        const scale = Math.min(1, max / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const cx = canvas.getContext('2d');
        cx.fillStyle = '#fff'; cx.fillRect(0, 0, w, h);
        cx.drawImage(img, 0, 0, w, h);
        let out = canvas.toDataURL('image/png');
        if (out.length > 1_200_000) out = canvas.toDataURL('image/jpeg', 0.88);
        resolve(out);
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}
$('#stPayQrFile').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  showError($('#stPayQrError'), '');
  try {
    adminPayQr = await resizeQrFile(file);
    $('#stPayQrUrl').value = '';
    renderAdminPayQr();
  } catch (err) { showError($('#stPayQrError'), err.message); }
});
$('#stPayQrUrl').addEventListener('input', renderAdminPayQr);
$('#stPayQrClear').addEventListener('click', () => {
  adminPayQr = '';
  $('#stPayQrUrl').value = '';
  $('#stPayQrFile').value = '';
  showError($('#stPayQrError'), '');
  renderAdminPayQr();
});

$('#refreshAdminTx').addEventListener('click', loadAdminSettings);
$('#refreshDeposits').addEventListener('click', loadAdminDeposits);
$('#testProxyBtn').addEventListener('click', async () => {
  const out = $('#testProxyResult');
  out.style.color = 'var(--muted)';
  out.textContent = 'Testing proxy…';
  try {
    const r = await api('/api/admin/proxy/test', { method: 'POST', body: {} });
    if (r.ok) {
      let ip = '';
      try { ip = JSON.parse(r.body).ip || ''; } catch { ip = String(r.body || '').slice(0, 60); }
      out.style.color = 'var(--green)';
      out.textContent = `Working ✔ exit IP ${ip} (${r.proxy.label} · ${r.duration_ms} ms)`;
    } else {
      out.style.color = 'var(--red)';
      out.textContent = `Failed — ${r.error || `HTTP ${r.status}: ${String(r.body || '').slice(0, 120)}`}`;
    }
  } catch (err) {
    out.style.color = 'var(--red)';
    out.textContent = 'Failed — ' + err.message;
  }
});

/* ------------------------------------------------------------------ */
/* Modal wiring + init                                                */
/* ------------------------------------------------------------------ */

$('#modalCancel').addEventListener('click', closeModal);
$('#modalHost').addEventListener('click', (e) => { if (e.target.id === 'modalHost') closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modalHost').classList.contains('hidden')) closeModal(); });

(async function init() {
  // referral link capture: /?ref=CODE → prefill registration form
  const params = new URLSearchParams(location.search);
  const ref = params.get('ref');
  if (ref) $('#regRef').value = ref.toUpperCase();
  try {
    await boot();
  } catch {
    showAuth(ref ? 'register' : 'login');
  }
})();
