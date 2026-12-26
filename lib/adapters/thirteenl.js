import crypto from 'node:crypto';
import { request as pwRequest } from 'playwright';
import { PNG } from 'pngjs';
import { computePuzzleShift } from '../captcha.js';
import { sleep, rand, randInt, randomPhone, randomPassword, randomHex } from '../human.js';

/**
 * 13l.bet direct registration adapter.
 *
 * Flow (reverse-engineered from the site's own JS):
 *  1. Signed request helper: clean payload (drop '', null, arrays, track/signature/timestamp),
 *     sort keys recursively, MD5 the JSON, uppercase -> `signature`; `timestamp` = unix seconds;
 *     `random` = 12-digit number (included in the signed payload).
 *  2. POST https://13l.bet/api/Home/Captcha  { language:'en', random, signature, timestamp }
 *       -> { captchaId, backgroundImage (data URL), sliderImage (data URL) }
 *  3. Solve the puzzle locally: normalized gradient correlation of the slider piece against the
 *     background over all horizontal shifts (computePuzzleShift), scale source px -> 340 CSS px.
 *  4. POST https://13l.bet/api/Home/Register with phone 91XXXXXXXXXX, password, invite code,
 *     captchaId and a synthesized human-like pointer `track`.
 *  5. Success -> code 0 + JWT token (uid/nickname read from the JWT payload).
 */

const BASE = 'https://13l.bet';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36';
const BG_W = 340;
const BG_H = 212;
const SLIDER_W = 68;
const SLIDER_H = 212;

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex').toUpperCase();

function random12() {
  let s = String(randInt(1, 9));
  for (let i = 0; i < 11; i++) s += String(randInt(0, 9));
  return Number(s);
}

/** Mirror of the site's request signer. `payload` gets `random`, `signature`, `timestamp` added. */
export function signPayload(payload) {
  const body = { ...payload };
  body.random = random12();
  const signed = {};
  for (const k of Object.keys(body).sort()) {
    const v = body[k];
    if (k === 'signature' || k === 'track' || k === 'timestamp') continue;
    if (v === '' || v === null || v === undefined || Array.isArray(v)) continue;
    signed[k] = v;
  }
  body.signature = md5(JSON.stringify(signed));
  body.timestamp = Math.floor(Date.now() / 1000);
  return body;
}

function dataUrlToPng(dataUrl) {
  if (!dataUrl || !dataUrl.includes(',')) return null;
  try {
    return PNG.sync.read(Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'));
  } catch {
    return null;
  }
}

/** Synthesize a pointer track similar to the site's captcha widget: [{x,y,t}], duplicated samples, ease-out. */
export function synthesizeTrack(deltaCss) {
  const target = Math.round(Math.max(4, Math.min(BG_W - SLIDER_W, deltaCss)));
  const duration = Math.round(rand(1500, 2300));
  const tracks = [];
  const samples = Math.max(14, Math.round(duration / 34));
  const wobble = rand(0.6, 1.8);
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    const eased = 1 - Math.pow(1 - t, 2.2);
    const x = i === 0 ? 4 : Math.max(4, Math.min(target, Math.round(target * eased)));
    const y = Math.round(Math.sin(t * 9) * wobble + rand(-0.7, 0.7));
    const at = Math.round(duration * t) + (i === 0 ? 16 : 0);
    const entry = { x: Math.round(x), y: Math.round(Math.max(-2, Math.min(3, y))), t: Math.round(at) };
    tracks.push(entry, { ...entry });
  }
  // a few stationary tail samples at the gap
  for (let k = 0; k < 3; k++) {
    const entry = { x: target, y: 1, t: duration + 16 * (k + 1) };
    tracks.push(entry, { ...entry });
  }
  const end = Date.now();
  return {
    track: {
      backgroundImageWidth: BG_W,
      backgroundImageHeight: BG_H,
      sliderImageWidth: SLIDER_W,
      sliderImageHeight: SLIDER_H,
      startTime: new Date(end - duration - 16).toISOString(),
      endTime: new Date(end).toISOString(),
      tracks,
    },
    target,
  };
}

function decodeJwt(token) {
  try {
    const part = String(token).split('.')[1];
    if (!part) return {};
    return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch {
    return {};
  }
}

async function postJson(ctx, origin, path, body) {
  const res = await ctx.post(`${origin}${path}`, {
    data: body,
    headers: {
      accept: 'application/json, text/plain, */*',
      'accept-language': 'en-IN,en;q=0.9',
      'content-type': 'application/json',
      origin,
      referer: `${origin}/register`,
    },
    timeout: 25000,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status(), json, text };
}

export async function detectExitIp(ctx) {
  const probes = ['https://api.ipify.org?format=json', 'https://ip.decodo.com/json'].map(async (url) => {
    const res = await ctx.get(url, { timeout: 5000, failOnStatusCode: false });
    if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
    const j = await res.json();
    const ip = j.ip || j.query || j.origin || j.address;
    if (!ip) throw new Error('no ip in response');
    return String(ip).split(',')[0].trim();
  });
  try {
    return await Promise.any(probes);
  } catch {
    return 'unknown';
  }
}

export async function run13l(job) {
  const started = Date.now();
  const log = (msg) => { try { job.log?.(`[#${job.index}] ${msg}`); } catch {} };
  // Several sites in the catalog run the same API platform as 13l.bet; use the
  // game's own origin when the job carries a remote target URL.
  let origin = BASE;
  try {
    const u = new URL(job.targetUrl || '');
    if (u.protocol === 'http:' || u.protocol === 'https:') origin = u.origin;
  } catch {}
  let phone = randomPhone();
  let phonePrefix = '91';
  let password = randomPassword(randInt(10, 12));
  const inviteCode = job.inviteCode || '';
  const result = {
    index: job.index,
    phone,
    password,
    invite_code: inviteCode,
    ip: 'unknown',
    status: 'failed',
    message: '',
    uid: '',
    nickname: '',
    url: `${origin}/register`,
    screenshot: '',
    duration_ms: 0,
    created_at: new Date().toISOString(),
    adapter: '13l',
  };

  let ctx = null;
  let ipPromise = null;
  try {
    const opts = {
      userAgent: UA,
      timeout: 25000,
      ignoreHTTPSErrors: true,
      extraHTTPHeaders: {
        'sec-ch-ua': '"Chromium";v="161", "Google Chrome";v="161", "Not?A_Brand";v="24"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
      },
    };
    if (job.proxy) opts.proxy = job.proxy;
    ctx = await pwRequest.newContext(opts);
    // Resolve the exit IP in parallel with the registration calls (saves a full proxy round-trip).
    ipPromise = detectExitIp(ctx).catch(() => 'unknown');
    log(`direct adapter ready (${job.proxy ? 'residential proxy' : 'direct'})`);

    let phoneAttempts = 0;
    let captchaAttempts = 0;
    let rateRetries = 0;
    const maxPhoneAttempts = 3;
    const maxCaptchaAttempts = 4;

    while (phoneAttempts < maxPhoneAttempts) {
      phoneAttempts++;
      result.phone = phone;
      result.password = password;

      // --- fetch captcha (fresh for each attempt) ---
      const capPayload = signPayload({ language: 'en' });
      const capRes = await postJson(ctx, origin, '/api/Home/Captcha', capPayload);
      const capJson = capRes.json;
      if (capRes.status !== 200 || !capJson || capJson.code !== 0 || !capJson.data?.captchaId) {
        result.message = `Captcha API error: ${capJson?.msg || `HTTP ${capRes.status}`}`;
        log(result.message);
        if (capJson?.msg && /signature|timestamp/i.test(capJson.msg)) break;
        continue;
      }
      const { captchaId, backgroundImage, sliderImage } = capJson.data;
      const bgPng = dataUrlToPng(backgroundImage);
      const slPng = dataUrlToPng(sliderImage);
      const match = bgPng && slPng ? computePuzzleShift(bgPng, slPng) : null;
      if (!match) {
        result.message = 'Could not solve slider puzzle image';
        log(result.message);
        continue;
      }

      captchaAttempts++;
      const deltaCss = match.x * (BG_W / bgPng.width);
      const { track, target } = synthesizeTrack(deltaCss);
      log(`captcha ${captchaAttempts}: gap at source x=${match.x} (score ${match.ncc.toFixed(2)}) -> drag ${target}px`);

      // --- register ---
      const userName = `${phonePrefix}${phone}`;
      const regPayload = signPayload({
        loginType: 'Mobile',
        userName,
        password,
        inviteCode,
        code: '',
        captchaId,
        track,
        deviceId: '',
        browserId: randomHex(32),
        packageName: '',
        language: 'en',
      });
      const regRes = await postJson(ctx, origin, '/api/Home/Register', regPayload);
      const reg = regRes.json;
      const msg = String(reg?.msg || `HTTP ${regRes.status}`);
      const code = reg?.code;
      const msgCode = reg?.msgCode;

      if (regRes.status === 200 && code === 0) {
        const data = reg.data || {};
        const jwt = decodeJwt(data.token);
        result.uid = String(jwt.UserId || jwt.userId || data.userId || data.uid || data.id || '');
        result.nickname = String(jwt.NickName || jwt.nickName || data.nickname || data.nickName || '');
        result.user_name = userName;
        result.status = 'success';
        result.message = 'Account created';
        log(`registered ✔ uid=${result.uid || '?'} nickname=${result.nickname || '?'}`);
        break;
      }

      log(`register rejected: ${msg} (code ${code}, msgCode ${msgCode})`);

      if (/slider|captcha/i.test(msg)) {
        result.message = msg;
        if (captchaAttempts >= maxCaptchaAttempts) break;
        await sleep(rand(800, 1600));
        continue;
      }
      if (/too frequent|try again later|busy|too many/i.test(msg) && rateRetries < 3) {
        rateRetries++;
        phoneAttempts = Math.max(0, phoneAttempts - 1);
        result.message = msg;
        log(`rate limited (${msg}) — retrying with a fresh captcha`);
        await sleep(rand(1200, 2200));
        continue;
      }
      if (/^phone number is wrong$/i.test(msg.trim()) && phonePrefix === '91') {
        // Same API platform, Pakistani numbering (+92, e.g. 92NOVA) — retry
        // with the other country prefix instead of burning a phone retry.
        result.message = msg;
        phonePrefix = '92';
        phoneAttempts = Math.max(0, phoneAttempts - 1);
        phone = randomPhone();
        password = randomPassword(randInt(10, 12));
        log(`phone number rejected — retrying with +${phonePrefix} prefix`);
        await sleep(rand(500, 1000));
        continue;
      }
      if (/already (been )?registered|has been registered|already exists/i.test(msg)) {
        // phone number collision -> retry with a fresh number (captcha consumed)
        result.message = msg;
        if (phoneAttempts >= maxPhoneAttempts) break;
        phone = randomPhone();
        password = randomPassword(randInt(10, 12));
        log('number already registered — trying a fresh number');
        await sleep(rand(600, 1200));
        continue;
      }
      result.message = msg;
      break;
    }
  } catch (err) {
    result.status = 'failed';
    result.message = `Adapter error: ${String(err?.message || err).split('\n')[0].slice(0, 180)}`;
    log(result.message);
  } finally {
    if (ipPromise) {
      try {
        const ip = await Promise.race([ipPromise, sleep(1500).then(() => 'unknown')]);
        if (ip && ip !== 'unknown') result.ip = ip;
      } catch {}
    }
    try { if (ctx) await ctx.dispose(); } catch {}
    result.duration_ms = Date.now() - started;
  }
  return result;
}
