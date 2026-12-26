import crypto from 'node:crypto';
import { config } from './config.js';

const accounts = new Map(); // phone -> account (in-memory, demo only)
const rateBuckets = new Map(); // ip -> array of epoch ms timestamps
const invalidInviteCounts = new Map(); // ip -> count
const telemetry = []; // ring buffer capped at MAX_TELEMETRY
const telemetryTotals = {
  total: 0,
  success: 0,
  rate_limited: 0,
  invalid_phone: 0,
  invalid_password: 0,
  missing_invite: 0,
  invalid_invite: 0,
  duplicate_phone: 0,
};
const signalTotals = {};
const MAX_TELEMETRY = 500;

const DEMO_INVITE = 'DEMO123';

function clientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

function recordTelemetry(req, { outcome, windowCount, signals }) {
  const ip = clientIp(req);
  const ua = String(req.headers['user-agent'] || '').slice(0, 160);
  let score = 0;
  for (const s of signals) {
    signalTotals[s] = (signalTotals[s] || 0) + 1;
    if (s === 'fast_burst') score += 35;
    else if (s === 'repeated_invalid_invite') score += 30;
    else if (s === 'headless_ua_hint') score += 25;
    else if (s === 'missing_accept_language') score += 10;
    else if (s === 'missing_referer') score += 10;
  }
  const event = {
    at: new Date().toISOString(),
    ip,
    ua,
    window_count: windowCount,
    outcome,
    anomaly_score: Math.min(100, score),
    signals,
  };
  telemetryTotals.total++;
  if (telemetryTotals[outcome] !== undefined) telemetryTotals[outcome]++;
  telemetry.unshift(event);
  if (telemetry.length > MAX_TELEMETRY) telemetry.length = MAX_TELEMETRY;
  return event;
}

function collectSignals(req, ip, windowCount, outcome) {
  const signals = [];
  const ua = String(req.headers['user-agent'] || '');
  if (windowCount >= Math.max(3, Math.ceil(config.demoRateLimitMax * 0.6))) signals.push('fast_burst');
  if (!req.headers['accept-language']) signals.push('missing_accept_language');
  if (!req.headers.referer && !req.headers.origin) signals.push('missing_referer');
  if (/headless|playwright|puppeteer|selenium|curl\/|python-requests/i.test(ua)) signals.push('headless_ua_hint');
  if (outcome === 'invalid_invite') {
    const n = (invalidInviteCounts.get(ip) || 0) + 1;
    invalidInviteCounts.set(ip, n);
    if (n >= 2) signals.push('repeated_invalid_invite');
  }
  return signals;
}

function checkRateLimit(ip, now) {
  const windowMs = config.demoRateLimitWindowMs;
  const maxReqs = config.demoRateLimitMax;
  const cutoff = now - windowMs;
  const prev = rateBuckets.get(ip) || [];
  const recent = prev.filter((t) => t > cutoff);
  recent.push(now);
  rateBuckets.set(ip, recent);
  if (rateBuckets.size > 2000) {
    for (const [k, list] of rateBuckets) {
      if (!list.length || list[list.length - 1] <= cutoff) rateBuckets.delete(k);
    }
  }
  const limited = recent.length > maxReqs;
  const retryAfterSec = limited ? Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000)) : 0;
  return { limited, count: recent.length, retryAfterSec };
}

const landing = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DemoPlay — Play &amp; Win</title>
<style>
  *{box-sizing:border-box}body{margin:0;font-family:system-ui,Segoe UI,Roboto,sans-serif;background:#0f1117;color:#f4f6fb}
  header{display:flex;align-items:center;justify-content:space-between;padding:18px 40px;border-bottom:1px solid #232838}
  .logo{font-weight:800;font-size:20px;color:#ffb02e}.logo span{color:#ff5a3d}
  nav a{color:#aab2c5;text-decoration:none;margin-left:22px;font-size:14px}
  .hero{display:flex;gap:40px;align-items:center;padding:70px 40px;max-width:1100px;margin:auto}
  .hero h1{font-size:44px;line-height:1.1;margin:0 0 16px}.hero p{color:#aab2c5;font-size:17px;line-height:1.5}
  .cta{background:#ff5a3d;color:#fff;border:0;border-radius:10px;padding:14px 30px;font-size:16px;font-weight:700;cursor:pointer;margin-top:10px}
  .btn-login{background:transparent;color:#f4f6fb;border:1px solid #333a4f;border-radius:10px;padding:10px 22px;font-size:14px;cursor:pointer}
  .cards{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;padding:20px 40px 70px;max-width:1100px;margin:auto}
  .card{background:#171b26;border:1px solid #232838;border-radius:14px;padding:24px}.card h3{margin:0 0 8px;font-size:17px}.card p{color:#8f98ae;font-size:14px;margin:0}
  .badge{display:inline-block;background:#2a1a14;color:#ff8a5c;border-radius:999px;padding:4px 12px;font-size:12px;font-weight:700;margin-bottom:14px}
  .toast{position:fixed;top:20px;right:20px;background:#1d2230;color:#fff;padding:12px 18px;border-radius:10px;opacity:0;transition:opacity .25s;font-size:14px}
</style></head>
<body>
<header>
  <div class="logo">Demo<span>Play</span></div>
  <nav><a href="/demo">Home</a><a href="/demo#games">Games</a><a href="/demo#promo">Promo</a></nav>
  <div><button class="btn-login">Login</button> <button class="cta" style="padding:10px 22px;margin:0" onclick="location.href='/demo/signup'">Register</button></div>
</header>
<section class="hero">
  <div>
    <span class="badge">WELCOME BONUS ₹500</span>
    <h1>Play smart.<br>Win big every day.</h1>
    <p>DemoPlay is a sample target used to test the signup automation panel. Create an account with your mobile number and an invitation code to unlock daily rewards, instant withdrawals and 100+ games.</p>
    <button class="cta" onclick="location.href='/demo/signup'">Register Now</button>
  </div>
  <div style="flex:1;min-width:280px">
    <div class="cards" style="padding:0;grid-template-columns:1fr 1fr">
      <div class="card"><h3>Fast deposits</h3><p>UPI &amp; bank transfers in seconds.</p></div>
      <div class="card"><h3>24×7 support</h3><p>Real humans, real quick.</p></div>
      <div class="card"><h3>Daily rewards</h3><p>Spin &amp; win on every login.</p></div>
      <div class="card"><h3>Secure</h3><p>Bank-grade encryption.</p></div>
    </div>
  </div>
</section>
<script>
  document.querySelectorAll('a[href^="/demo#"]').forEach(function(a){ a.addEventListener('click', function(e){ e.preventDefault(); }); });
</script>
</body></html>`;

const signup = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DemoPlay — Register</title>
<style>
  *{box-sizing:border-box}body{margin:0;font-family:system-ui,Segoe UI,Roboto,sans-serif;background:#0f1117;color:#f4f6fb;min-height:100vh}
  header{display:flex;align-items:center;justify-content:space-between;padding:18px 40px;border-bottom:1px solid #232838}
  .logo{font-weight:800;font-size:20px;color:#ffb02e}.logo span{color:#ff5a3d}
  .wrap{max-width:440px;margin:46px auto;padding:0 18px}
  .panel{background:#171b26;border:1px solid #232838;border-radius:16px;padding:28px}
  h1{margin:0 0 6px;font-size:24px}.sub{color:#8f98ae;font-size:14px;margin:0 0 22px}
  .tabs{display:flex;gap:10px;margin-bottom:20px}.tabs button{flex:1;padding:11px;border-radius:10px;border:1px solid #2a3044;background:transparent;color:#aab2c5;font-weight:600;cursor:pointer}
  .tabs button.active{background:#ff5a3d;border-color:#ff5a3d;color:#fff}
  label{display:block;font-size:13px;color:#aab2c5;margin:14px 0 6px}
  .phone-row{display:flex;gap:8px}.prefix{background:#0f1117;border:1px solid #2a3044;border-radius:10px;padding:12px 12px;color:#aab2c5;font-size:14px;display:flex;align-items:center}
  input[type=text],input[type=tel],input[type=password],input[type=number]{width:100%;background:#0f1117;border:1px solid #2a3044;color:#f4f6fb;border-radius:10px;padding:12px 14px;font-size:15px;outline:none}
  input:focus{border-color:#ff5a3d}
  .slider-track{position:relative;height:52px;border-radius:26px;background:#0f1117;border:1px solid #2a3044;margin-top:22px;overflow:hidden;user-select:none}
  .slider-fill{position:absolute;left:0;top:0;bottom:0;width:0;background:linear-gradient(90deg,#ff5a3d,#ffb02e);opacity:.35;border-radius:26px}
  .slider-label{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:14px;color:#aab2c5;pointer-events:none}
  .slider-handle{position:absolute;left:2px;top:3px;width:46px;height:44px;border-radius:22px;background:#ff5a3d;display:flex;align-items:center;justify-content:center;font-size:18px;cursor:grab;touch-action:none;z-index:2}
  .slider-track.verified{border-color:#2ecc71}.slider-track.verified .slider-fill{background:#2ecc71;opacity:.45;width:100%!important}
  .slider-track.verified .slider-label{color:#7ff0b0;font-weight:700}
  .slider-track.verified .slider-handle{opacity:0;pointer-events:none}
  .submit{width:100%;margin-top:22px;background:#ff5a3d;color:#fff;border:0;border-radius:10px;padding:14px;font-size:16px;font-weight:700;cursor:pointer}
  .submit:hover{filter:brightness(1.08)}
  .msg{margin-top:14px;font-size:14px;min-height:20px}.msg.error{color:#ff6b6b}.msg.ok{color:#2ecc71}
  .toast{position:fixed;top:20px;right:20px;background:#3a1c1c;color:#ffb4b4;padding:12px 18px;border-radius:10px;opacity:0;transition:opacity .25s;font-size:14px;z-index:10}
  .toast.show{opacity:1}
  .success{text-align:center;padding:10px 0 6px}.success .tick{width:64px;height:64px;border-radius:50%;background:#1f3b2c;color:#2ecc71;font-size:34px;display:flex;align-items:center;justify-content:center;margin:0 auto 16px}
  .success h2{margin:0 0 8px;font-size:22px}.success p{color:#aab2c5;font-size:14px;line-height:1.5}
  .hidden{display:none}
</style></head>
<body>
<header><div class="logo" onclick="location.href='/demo'" style="cursor:pointer">Demo<span>Play</span></div><span style="color:#8f98ae;font-size:13px">Secure registration</span></header>
<div class="wrap">
  <div class="panel">
    <div id="formView">
      <h1>Create account</h1>
      <p class="sub">Register with your mobile number to get started.</p>
      <div class="tabs"><button class="active" type="button">Register</button><button type="button" onclick="showError('Login is not part of this demo.')">Password Login</button></div>
      <form id="regForm" novalidate>
        <label for="phone">Mobile number</label>
        <div class="phone-row"><div class="prefix">+91</div><input id="phone" name="phone" type="tel" inputmode="numeric" maxlength="10" placeholder="Enter your phone number" autocomplete="off"></div>
        <label for="password">Password</label>
        <input id="password" name="password" type="password" placeholder="Password: 8-15 letters and numbers" autocomplete="off">
        <label for="confirm">Confirm password</label>
        <input id="confirm" name="confirm" type="password" placeholder="Enter the password again" autocomplete="off">
        <label for="invite">Invitation code</label>
        <input id="invite" name="invite" type="text" placeholder="Please enter invite code" autocomplete="off">
        <div class="slider-track" id="sliderTrack">
          <div class="slider-fill" id="sliderFill"></div>
          <div class="slider-label" id="sliderLabel">Slide to verify</div>
          <div class="slider-handle" id="sliderHandle" role="slider" aria-label="Slide to verify">›</div>
        </div>
        <button class="submit" type="submit" id="submitBtn">Register</button>
        <div class="msg" id="msg"></div>
      </form>
    </div>
    <div id="successView" class="success hidden">
      <div class="tick">✓</div>
      <h2>Registration successful!</h2>
      <p>Welcome to DemoPlay, <b id="okPhone"></b>.<br>Your player ID is <b id="okUid"></b>. You can now log in and start playing.</p>
    </div>
  </div>
</div>
<div class="toast" id="toast"></div>
<script>
  var track = document.getElementById('sliderTrack');
  var handle = document.getElementById('sliderHandle');
  var fill = document.getElementById('sliderFill');
  var label = document.getElementById('sliderLabel');
  var verified = false, dragging = false, startX = 0, startLeft = 0, maxLeft = 0;

  function layout() { maxLeft = track.clientWidth - handle.offsetWidth - 4; }
  layout(); window.addEventListener('resize', layout);

  function onDown(e) {
    if (verified) return;
    dragging = true; startX = e.clientX; startLeft = handle.offsetLeft; handle.style.cursor = 'grabbing';
    try { handle.setPointerCapture(e.pointerId); } catch (err) {}
  }
  function onMove(e) {
    if (!dragging || verified) return;
    var dx = e.clientX - startX;
    var left = Math.max(2, Math.min(maxLeft + 2, startLeft + dx));
    handle.style.left = left + 'px';
    fill.style.width = (left + handle.offsetWidth) + 'px';
    if (left >= maxLeft - 1) { verified = true; dragging = false; track.classList.add('verified'); label.textContent = 'Verified'; handle.style.cursor = 'default'; }
  }
  function onUp() {
    if (!dragging) return;
    dragging = false; handle.style.cursor = 'grab';
    if (!verified) {
      handle.style.transition = 'left .2s'; handle.style.left = '2px'; fill.style.width = '0';
      setTimeout(function(){ handle.style.transition = ''; }, 220);
    }
  }
  handle.addEventListener('pointerdown', onDown);
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
  document.addEventListener('pointercancel', onUp);

  var toastTimer = null;
  function toast(text) {
    var t = document.getElementById('toast'); t.textContent = text; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(function(){ t.classList.remove('show'); }, 2600);
  }
  function showError(text) {
    var m = document.getElementById('msg'); m.className = 'msg error'; m.textContent = text; toast(text);
  }
  function showOk(text) {
    var m = document.getElementById('msg'); m.className = 'msg ok'; m.textContent = text;
  }

  var attempts = 0;
  document.getElementById('regForm').addEventListener('submit', function(e) {
    e.preventDefault();
    var phone = document.getElementById('phone').value.trim();
    var password = document.getElementById('password').value;
    var confirm = document.getElementById('confirm').value;
    var invite = document.getElementById('invite').value.trim();
    document.getElementById('msg').textContent = '';
    if (!/^[6-9][0-9]{9}$/.test(phone)) return showError('Please enter a valid 10-digit mobile number.');
    if (!/^[A-Za-z0-9]{8,15}$/.test(password)) return showError('Password must be 8-15 letters and numbers.');
    if (password !== confirm) return showError('The two passwords do not match.');
    if (!invite) return showError('Please enter invite code.');
    if (!verified) return showError('Please complete the slider captcha.');
    var btn = document.getElementById('submitBtn'); btn.disabled = true; btn.textContent = 'Registering...';
    fetch('/demo/api/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: phone, password: password, invite: invite }) })
      .then(function(r){ return r.json().then(function(j){ return { ok: r.ok, body: j }; }); })
      .then(function(res){
        btn.disabled = false; btn.textContent = 'Register';
        if (!res.ok || res.body.code !== 0) { attempts++; if (attempts >= 2 && !track.classList.contains('verified')) {} return showError(res.body.msg || 'Registration failed'); }
        document.getElementById('formView').classList.add('hidden');
        document.getElementById('okPhone').textContent = '+91 ' + phone;
        document.getElementById('okUid').textContent = res.body.data.uid;
        document.getElementById('successView').classList.remove('hidden');
      })
      .catch(function(){ btn.disabled = false; btn.textContent = 'Register'; showError('Network error, please try again.'); });
  });
</script>
</body></html>`;

export function registerDemoRoutes(app) {
  app.get('/demo', (req, res) => {
    res.type('html').send(landing);
  });
  app.get('/demo/signup', (req, res) => {
    res.type('html').send(signup);
  });
  app.post('/demo/api/register', (req, res) => {
    const now = Date.now();
    const ip = clientIp(req);
    const rl = checkRateLimit(ip, now);
    if (rl.limited) {
      const signals = collectSignals(req, ip, rl.count, 'rate_limited');
      recordTelemetry(req, { outcome: 'rate_limited', windowCount: rl.count, signals });
      res.setHeader('Retry-After', String(rl.retryAfterSec));
      return res.status(429).json({ code: 429, msg: 'Too many registration attempts. Please slow down.' });
    }
    const { phone, password, invite } = req.body || {};
    const ph = String(phone || '').trim();
    const fail = (code, outcome, msg) => {
      const signals = collectSignals(req, ip, rl.count, outcome);
      recordTelemetry(req, { outcome, windowCount: rl.count, signals });
      return res.json({ code, msg });
    };
    if (!/^[6-9][0-9]{9}$/.test(ph)) return fail(11, 'invalid_phone', 'Please enter a valid mobile number.');
    if (!/^[A-Za-z0-9]{8,15}$/.test(String(password || ''))) return fail(12, 'invalid_password', 'Password must be 8-15 letters and numbers.');
    if (!invite) return fail(13, 'missing_invite', 'Please enter invite code.');
    if (String(invite).trim() !== DEMO_INVITE) return fail(14, 'invalid_invite', 'Invalid invitation code.');
    if (accounts.has(ph)) return fail(15, 'duplicate_phone', 'This mobile number has already been registered.');
    const uid = String(10000000 + crypto.randomInt(0, 89999999));
    accounts.set(ph, { phone: ph, password: String(password), uid, created_at: new Date().toISOString() });
    const signals = collectSignals(req, ip, rl.count, 'success');
    recordTelemetry(req, { outcome: 'success', windowCount: rl.count, signals });
    return res.json({ code: 0, msg: 'Registration successful', data: { uid, phone: ph } });
  });
  app.get('/demo/api/accounts', (req, res) => {
    res.json({ accounts: [...accounts.values()].map((a) => ({ phone: a.phone, uid: a.uid, created_at: a.created_at })) });
  });
  app.get('/demo/api/telemetry', (req, res) => {
    res.json({
      window_ms: config.demoRateLimitWindowMs,
      max_requests: config.demoRateLimitMax,
      totals: { ...telemetryTotals },
      signals: { ...signalTotals },
      recent: telemetry.slice(0, 50),
    });
  });
  app.post('/demo/api/reset', (req, res) => {
    accounts.clear();
    rateBuckets.clear();
    invalidInviteCounts.clear();
    telemetry.length = 0;
    for (const k of Object.keys(telemetryTotals)) telemetryTotals[k] = 0;
    for (const k of Object.keys(signalTotals)) delete signalTotals[k];
    res.json({ ok: true });
  });
}
