import { config, proxyProvider, resolveLocalUrl } from './config.js';
import { db, addOrderToDB, saveDB, getOrderSnapshotById } from './store.js';
import { acquireProxy, buildResidentialProxy, isFreeProxy, reportProxyResult, newSessionId, proxySummary, warmProxyPoolFor, ensureProxymaCreds } from './proxy.js';
import { randomCode, newId } from './password.js';
import { adjustBalance } from './wallet.js';
import { runSignup } from './signupWorker.js';
import { run13l } from './adapters/thirteenl.js';
import { runWebapi } from './adapters/webapi.js';

const SPEED_DELAYS = {
  slow: [16000, 32000],
  medium: [7000, 16000],
  fast: [2500, 6500],
};

// Messages that mean the residential proxy itself is unusable (dead link, auth
// rejected, account suspended, local proxy error). Used to retry a failed signup
// directly so a proxy outage does not cost the customer a paid signup.
const PROXY_FAILURE_RE = /ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|ERR_PROXY_AUTH|ERR_SOCKS_CONNECTION_FAILED|ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_CONNECTION_REFUSED|ERR_TIMED_OUT|ERR_CERT_|ERR_SSL_|unable to verify the first certificate|banned because|proxy server|proxy connection|proxy.*(?:fail|refus|unavail)|Captcha API error: HTTP 403|RegisterState error: HTTP 40[137]|HTTP 407|Timeout \d+ms exceeded|apiRequestContext\.\w+:.*(?:Timeout|ECONN|socket|EPIPE)|ECONNRESET|ETIMEDOUT|socket hang up|blocked by Cloudflare|Network error, please refresh|Verification failed, please try again|currency is unavailable|ERR_HTTP_RESPONSE_CODE_FAILURE|register rejected: HTTP 40[13]/i;

const orders = new Map(); // id -> live order state
let activeCount = 0;
const pending = []; // order ids waiting for a free worker slot

function nowIso() {
  return new Date().toISOString();
}

/** Change worker concurrency live (1–16) and wake the queue if new slots opened. */
export function setConcurrency(n) {
  const v = Math.max(1, Math.min(16, Math.floor(Number(n) || config.concurrency)));
  config.concurrency = v;
  try { pump(); } catch {}
  return v;
}

function normalizeSpeed(speed) {
  return ['slow', 'medium', 'fast'].includes(speed) ? speed : 'medium';
}

export function computeSummary(o) {
  const results = o.results || [];
  const s = {
    total: o.quantity,
    done: results.length,
    success: 0,
    failed: 0,
    otp_required: 0,
    pending: Math.max(0, o.quantity - results.length),
  };
  for (const r of results) {
    if (r.status === 'success') s.success++;
    else if (r.status === 'otp_required') s.otp_required++;
    else s.failed++;
  }
  return s;
}

export function publicOrder(o) {
  return {
    id: o.id,
    reference: o.reference,
    user_id: o.user_id,
    username: o.username || '',
    game_id: o.game_id,
    target_name: o.target_name,
    target_url: o.target_url,
    api_origin: o.api_origin || '',
    signup_url: o.signup_url,
    invite_code: o.invite_code,
    ip_mode: o.ip_mode,
    speed: o.speed,
    quantity: o.quantity,
    unit_price_paise: o.unit_price_paise || 0,
    total_paise: o.total_paise || 0,
    refunded_paise: o.refunded_paise || 0,
    adapter: o.adapter || 'browser',
    proxy: o.proxy,
    status: o.status,
    created_at: o.created_at,
    started_at: o.started_at || null,
    finished_at: o.finished_at || null,
    summary: computeSummary(o),
    results: o.results || [],
    logs: (o.logs || []).slice(-100),
  };
}

function snapshot(o) {
  return {
    id: o.id,
    reference: o.reference,
    user_id: o.user_id,
    username: o.username || '',
    game_id: o.game_id,
    target_name: o.target_name,
    target_url: o.target_url,
    api_origin: o.api_origin || '',
    signup_url: o.signup_url,
    invite_code: o.invite_code,
    ip_mode: o.ip_mode,
    speed: o.speed,
    quantity: o.quantity,
    unit_price_paise: o.unit_price_paise || 0,
    total_paise: o.total_paise || 0,
    refunded_paise: o.refunded_paise || 0,
    adapter: o.adapter || 'browser',
    proxy: o.proxy,
    status: o.status,
    created_at: o.created_at,
    started_at: o.started_at || null,
    finished_at: o.finished_at || null,
    summary: computeSummary(o),
    results: o.results || [],
    logs: (o.logs || []).slice(-60),
  };
}

function persist(o) {
  addOrderToDB(snapshot(o));
}

const lastPersist = new WeakMap();
function persistThrottled(o) {
  const t = Date.now();
  if (t - (lastPersist.get(o) || 0) > 3500) {
    lastPersist.set(o, t);
    persist(o);
  }
}

export function getOrder(id) {
  const live = orders.get(id);
  if (live) return publicOrder(live);
  const saved = getOrderSnapshotById(id);
  return saved ? { ...saved, logs: saved.logs || [], results: saved.results || [] } : null;
}

export function queueStats() {
  return {
    live_orders: orders.size,
    active_workers: activeCount,
    pending_orders: pending.length,
  };
}

export function listOrders({ user, all = false } = {}) {
  const includeAll = all && user?.role === 'admin';
  return db.orders
    .filter((saved) => includeAll || saved.user_id === user?.id)
    .map((saved) => {
      const live = orders.get(saved.id);
      const base = live ? publicOrder(live) : saved;
      return { ...base, logs: undefined, results: undefined };
    });
}

export function createOrder({ user, game, targetUrl, signupUrl, inviteCode, ipMode, speed, quantity }) {
  const qty = Math.max(1, Math.min(config.maxQuantity, Math.floor(Number(quantity) || 1)));
  const mode = ipMode === 'same' ? 'same' : 'different';
  const unitPrice = (mode === 'same' ? game.price_same_paise : game.price_different_paise) || 0;
  const totalPaise = unitPrice * qty;
  const freshUser = db.users.find((u) => u.id === user.id) || user;
  if ((freshUser.balance_paise || 0) < totalPaise) {
    const err = new Error(`Insufficient wallet balance. Order costs Rs ${(totalPaise / 100).toFixed(2)} but your balance is Rs ${((freshUser.balance_paise || 0) / 100).toFixed(2)}.`);
    err.status = 402;
    throw err;
  }

  const id = newId(8);
  const reference = `ORD-${randomCode(6)}`;
  if (totalPaise > 0) {
    adjustBalance(freshUser.id, -totalPaise, 'order_charge', `Order ${reference} — ${game.name} × ${qty} (${mode === 'same' ? 'same IP' : 'different IP'})`, { order_id: id, reference });
  }

  const order = {
    id,
    reference,
    user_id: freshUser.id,
    username: freshUser.username,
    game_id: game.id || null,
    target_name: game.name,
    target_url: targetUrl,
    api_origin: game.api_origin || '',
    signup_url: signupUrl || '',
    invite_code: String(inviteCode || '').trim(),
    ip_mode: mode,
    speed: normalizeSpeed(speed),
    quantity: qty,
    unit_price_paise: unitPrice,
    total_paise: totalPaise,
    refunded_paise: 0,
    adapter: game.adapter || 'browser',
    proxy: proxySummary(),
    status: 'queued',
    created_at: nowIso(),
    started_at: null,
    finished_at: null,
    cancelled: false,
    finalized: false,
    results: [],
    logs: [],
    inflight: 0,
    pending_count: qty,
    next_at: 0,
    shared_session: mode === 'same' ? newSessionId() : null,
    used_proxies: [], // free-list IPs already used in this order (for "different IP" mode)
  };
  orders.set(id, order);
  if (mode === 'different') warmProxyPoolFor(qty);
  log(order, `order created: ${qty} × ${game.name} (${order.adapter} adapter), charged Rs ${(totalPaise / 100).toFixed(2)}`);
  persist(order);
  pending.push(id);
  pump();
  return publicOrder(order);
}

export function cancelOrder(id, user) {
  const o = orders.get(id);
  if (!o) return null;
  if (user && user.role !== 'admin' && o.user_id !== user.id) return { forbidden: true };
  if (['completed', 'failed', 'cancelled'].includes(o.status) && o.finalized) return publicOrder(o);
  if (!o.cancelled) {
    o.cancelled = true;
    o.pending_count = 0;
    o.status = 'cancelled';
    log(o, 'order cancelled by user');
    if (o.inflight === 0) finalize(o);
    else {
      persist(o);
      // In-flight browser jobs can take a while (slow sites, proxy retries). Settle
      // the cancelled order after a short grace period so the refund is not held
      // hostage by a straggler; any result it produces afterwards is ignored.
      clearTimeout(o.cancelSettleTimer);
      o.cancelSettleTimer = setTimeout(() => {
        o.cancelSettleTimer = null;
        if (!o.finalized) {
          if (o.inflight > 0) log(o, `settling cancelled order with ${o.inflight} job(s) still running`);
          finalize(o, { force: true });
          pump();
        }
      }, 20_000);
      o.cancelSettleTimer.unref?.();
    }
    pump();
  }
  return publicOrder(o);
}

function log(o, msg) {
  o.logs.push({ at: nowIso(), msg: String(msg).slice(0, 400) });
  if (o.logs.length > 200) o.logs.splice(0, o.logs.length - 200);
}

function finalize(o, { force = false } = {}) {
  if (o.finalized) return;
  if (!force && (o.inflight > 0 || o.pending_count > 0)) return;
  clearTimeout(o.cancelSettleTimer);
  o.cancelSettleTimer = null;
  o.finalized = true;
  o.finished_at = nowIso();
  const s = computeSummary(o);
  const confirmed = s.success + s.otp_required; // both count as a created account (OTP = SMS code step pending)
  if (!o.cancelled) o.status = confirmed > 0 ? 'completed' : 'failed';

  // Billing reconciliation: customer pays for confirmed accounts (success + OTP-required).
  const payable = confirmed * (o.unit_price_paise || 0);
  const refundable = Math.max(0, (o.total_paise || 0) - payable);
  const refund = refundable - (o.refunded_paise || 0);
  if (refund > 0) {
    try {
      adjustBalance(o.user_id, refund, 'order_refund', `Refund for order ${o.reference} — ${Math.round(refund / Math.max(1, o.unit_price_paise || 1))} unconfirmed signup(s)`, { order_id: o.id, reference: o.reference });
      o.refunded_paise = refundable;
    } catch (err) {
      log(o, `refund failed: ${err.message}`);
    }
  }
  log(o, `order finished: ${s.success} ok, ${s.failed} failed, ${s.otp_required} otp-required; refunded Rs ${((o.refunded_paise || 0) / 100).toFixed(2)}`);
  persist(o);
  const evictTimer = setTimeout(() => {
    if (orders.get(o.id) === o && o.finalized) orders.delete(o.id);
  }, 60 * 1000);
  evictTimer.unref?.();
}

let pumpTimer = null;
function schedulePump(delayMs) {
  if (pumpTimer) return;
  pumpTimer = setTimeout(() => {
    pumpTimer = null;
    pump();
  }, Math.max(25, Math.min(delayMs, 1500)));
  pumpTimer.unref?.();
}

function pump() {
  // Launch jobs while worker capacity remains. `pending` holds the ids of orders
  // that still have unlaunched work; an order stays in the list until all of its
  // jobs have been launched.
  while (activeCount < config.concurrency) {
    let idx = -1;
    for (let i = 0; i < pending.length; i++) {
      const o = orders.get(pending[i]);
      if (!o || o.cancelled || o.pending_count <= 0) {
        pending.splice(i, 1);
        i--;
        if (o) finalize(o);
        continue;
      }
      if (o.next_at <= Date.now()) { idx = i; break; }
    }
    if (idx < 0) break;
    const id = pending[idx];
    const o = orders.get(id);
    // rotate to the back so multiple orders share worker slots fairly
    pending.splice(idx, 1);
    if (o.pending_count > 1) pending.push(id);
    if (o.status === 'queued') {
      o.status = 'running';
      o.started_at = nowIso();
      log(o, `order running: adapter=${o.adapter}, IP mode=${o.ip_mode}, speed=${o.speed}`);
      persist(o);
    }
    launchJob(o);
  }
  // If work remains but is waiting on a speed delay, wake up when the earliest order is due.
  if (pending.length && activeCount < config.concurrency) {
    let earliest = Infinity;
    for (const id of pending) {
      const o = orders.get(id);
      if (o && !o.cancelled && o.pending_count > 0) earliest = Math.min(earliest, o.next_at);
    }
    if (earliest !== Infinity) schedulePump(earliest - Date.now());
  }
  // finalize any order that has no work left
  for (const o of orders.values()) {
    if (!o.finalized && o.pending_count <= 0 && o.inflight <= 0) finalize(o);
  }
}

async function runAdapterForOrder(o, job) {
  if (o.adapter === '13l' || o.adapter === 'webapi') {
    const first = o.adapter === '13l' ? await run13l(job) : await runWebapi(job);
    if (first.status === 'failed' && !o.cancelled && /slider|captcha|adapter error|http \d+|timeout|econn|socket|network|fetch failed|RegisterState error/i.test(first.message || '')) {
      // Dead/blocked exit IP (free datacenter or residential — e.g. RegisterState
      // HTTP 401/403 from a bad residential IP): let the queue retry with a fresh
      // session/IP immediately instead of spending 30s+ on a browser fallback
      // through the same bad proxy.
      if (job.proxy && PROXY_FAILURE_RE.test(first.message || '')) return first;
      job.log?.(`[#${job.index}] direct adapter hit an issue (${first.message}) — falling back to browser worker`);
      const second = await runSignup(job);
      if (second.status !== 'success' && first.message && !String(second.message || '').includes(first.message)) {
        // Keep the direct-adapter error in the message so proxy failures are still detected and retried.
        return { ...second, adapter: 'browser-fallback', message: `${second.message || 'Browser fallback failed'} [api: ${first.message}]` };
      }
      return { ...second, adapter: 'browser-fallback' };
    }
    return first;
  }
  const res = await runSignup(job);
  return { ...res, adapter: 'browser' };
}

async function launchJob(o) {
  const index = (o.results?.length || 0) + (o.inflight || 0) + 1;
  o.inflight += 1;
  o.pending_count = Math.max(0, o.pending_count - 1);
  activeCount += 1;
  let result;
  try {
    const session = o.ip_mode === 'same' ? o.shared_session : newSessionId();
    const targetUrl = resolveLocalUrl(o.target_url);
    // Built-in local targets (the demo site on 127.0.0.1) can never be reached
    // through a remote residential proxy — always connect to them directly.
    const isLocalTarget = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(targetUrl || '');
    const usedProxies = new Set(o.used_proxies || []);
    const proxy = isLocalTarget ? null : await acquireProxy(session, { exclude: usedProxies, want: Math.min(150, (o.pending_count || 0) + 1) });
    if (proxy && !isLocalTarget) {
      o.used_proxies = o.used_proxies || [];
      o.used_proxies.push(proxy.server);
    }
    const job = {
      orderId: o.id,
      index,
      targetUrl,
      apiOrigin: o.api_origin || '',
      signupUrl: resolveLocalUrl(o.signup_url) || '',
      inviteCode: o.invite_code,
      proxy,
      session: session || null,
      log: (msg) => {
        log(o, msg);
        persistThrottled(o);
      },
    };
    log(o, `[job ${index}] started (${o.adapter} adapter${proxy ? `, session ${session}` : ', direct connection'})`);
    result = await runAdapterForOrder(o, job);
    // A dead/blocked proxy should not burn a paid signup: retry with another
    // free datacenter IP (list provider) or retry once directly.
    if (proxy && result.status === 'failed' && PROXY_FAILURE_RE.test(result.message || '')) {
      const provider = proxyProvider();
      const proxyWasFree = isFreeProxy(proxy);
      reportProxyResult(proxy, false);
      let recovered = false;
      if (proxyWasFree && (provider === 'list' || provider === 'hybrid')) {
        const tried = new Set([proxy.server]);
        for (let attempt = 2; attempt <= 3 && !recovered && result.status === 'failed' && PROXY_FAILURE_RE.test(result.message || ''); attempt++) {
          const next = await acquireProxy(`${session}b${attempt}`, { exclude: new Set([...usedProxies, ...tried]), want: Math.min(150, (o.pending_count || 0) + 1) });
          if (!next || tried.has(next.server)) break;
          tried.add(next.server);
          o.used_proxies = o.used_proxies || [];
          o.used_proxies.push(next.server);
          log(o, `[job ${index}] free proxy failed (${result.message}) — retrying with another datacenter IP (${String(next.server).replace(/^https?:\/\//, '')}, attempt ${attempt}/3)`);
          job.proxy = next;
          result = await runAdapterForOrder(o, job);
          if (result.status === 'success') { reportProxyResult(next, true); recovered = true; }
          else if (PROXY_FAILURE_RE.test(result.message || '')) reportProxyResult(next, false);
        }
      }
      // Paid residential provider: a failed/blocked exit IP gets a retry on a
      // brand-new sticky session (→ a different residential IP) before falling
      // back to direct. Proxyma IPs are randomized per port, so try twice.
      if (!recovered && result.status === 'failed' && PROXY_FAILURE_RE.test(result.message || '') && (provider === 'decodo' || provider === 'scrapeops' || provider === 'proxyma')) {
        const maxTries = provider === 'proxyma' ? 3 : 1;
        for (let attempt = 1; attempt <= maxTries && result.status === 'failed' && PROXY_FAILURE_RE.test(result.message || ''); attempt++) {
          // 407 = gateway rejected the cached Proxyma username/password (new account,
          // rotated password or stale cache): re-fetch credentials before retrying.
          if (provider === 'proxyma' && /HTTP 407/.test(result.message || '')) await ensureProxymaCreds(true).catch(() => {});
          const fresh = buildResidentialProxy(`${session}r${attempt}`);
          if (!fresh) break;
          log(o, `[job ${index}] residential IP failed (${result.message}) — retrying with a fresh session (new IP${maxTries > 1 ? `, attempt ${attempt}/${maxTries}` : ''})`);
          job.proxy = fresh;
          result = await runAdapterForOrder(o, job);
          if (result.status === 'success') recovered = true;
        }
      }
      // Hybrid mode: when the free datacenter IPs fail, retry on a fresh paid residential IP before going direct.
      if (!recovered && result.status === 'failed' && PROXY_FAILURE_RE.test(result.message || '') && provider === 'hybrid') {
        const paid = buildResidentialProxy(`${session}p`);
        if (paid) {
          log(o, `[job ${index}] datacenter IPs failed (${result.message}) — retrying with a residential IP`);
          job.proxy = paid;
          result = await runAdapterForOrder(o, job);
          if (result.status === 'success') recovered = true;
        }
      }
      if (!recovered && result.status === 'failed' && PROXY_FAILURE_RE.test(result.message || '')) {
        log(o, `[job ${index}] ${provider === 'list' || provider === 'hybrid' ? 'datacenter proxies unavailable' : 'residential proxy unavailable'} (${result.message}) — retrying directly without proxy`);
        job.proxy = null;
        result = await runAdapterForOrder(o, job);
      }
    } else if (proxy && result.status === 'success') {
      reportProxyResult(proxy, true);
    }
    result.index = index;
  } catch (err) {
    result = {
      index,
      phone: '', password: '', invite_code: o.invite_code, ip: 'unknown',
      status: 'failed', message: `Worker crashed: ${String(err.message || err).slice(0, 160)}`,
      screenshot: '', duration_ms: 0, created_at: nowIso(),
    };
  } finally {
    activeCount -= 1;
    o.inflight = Math.max(0, o.inflight - 1);
  }
  if (!o.cancelled) {
    o.results.push(result);
    log(o, `[job ${index}] ${result.status}${result.message ? ' — ' + result.message : ''}`);
  } else {
    log(o, `[job ${index}] finished after cancel: ${result.status}`);
  }
  const [minDelay, maxDelay] = SPEED_DELAYS[o.speed] || SPEED_DELAYS.medium;
  const jitter = minDelay + Math.random() * (maxDelay - minDelay);
  o.next_at = Date.now() + (o.pending_count > 0 && !o.cancelled ? jitter : 0);
  if (o.pending_count <= 0 || o.cancelled) finalize(o);
  else persist(o);
  pump();
}

/** On boot: finish/refund orders that were mid-flight when the process died. */
export function recoverInterruptedOrders() {
  let changed = false;
  for (const saved of db.orders) {
    if (['queued', 'running'].includes(saved.status)) {
      saved.finished_at = saved.finished_at || nowIso();
      const results = saved.results || [];
      const confirmed = results.filter((r) => r.status === 'success' || r.status === 'otp_required').length;
      saved.status = confirmed > 0 ? 'completed' : 'failed';
      const payable = confirmed * (saved.unit_price_paise || 0);
      const refundable = Math.max(0, (saved.total_paise || 0) - payable);
      const refund = refundable - (saved.refunded_paise || 0);
      if (refund > 0 && saved.user_id) {
        try {
          adjustBalance(saved.user_id, refund, 'order_refund', `Refund for interrupted order ${saved.reference}`, { order_id: saved.id, reference: saved.reference });
          saved.refunded_paise = refundable;
        } catch {}
      }
      saved.logs = [...(saved.logs || []), { at: nowIso(), msg: 'Interrupted by server restart — order closed and unconfirmed signups refunded' }].slice(-60);
      changed = true;
    }
  }
  if (changed) saveDB();
}
