import crypto from 'node:crypto';
import { request as pwRequest } from 'playwright';
import { PNG } from 'pngjs';
import { computePuzzleShift } from '../captcha.js';
import { sleep, rand, randInt, randomPhone, randomPassword, randomHex } from '../human.js';
import { synthesizeTrack, detectExitIp } from './thirteenl.js';

/**
 * Direct registration adapter for the 92GAME / 6CLUB "webapi" family
 * (api.<domain>/api/webapi/*). Flow reverse-engineered from the sites' JS:
 *
 *  1. Signed POST {api}/api/webapi/RegisterState  {language:0, random, signature, timestamp}
 *       -> flags: registerMobileState, isOpenRegisterCaptcha, isInvitecode ...
 *  2. Signed POST {api}/api/webapi/Captcha        {language:0, ...}
 *       -> { captchaId, backgroundImage, sliderImage }
 *  3. Solve the "Hold and slide" puzzle locally (computePuzzleShift) and build
 *     a human-like pointer track.
 *  4. Signed POST {api}/api/webapi/Register  {username, smsvcode:'', registerType:'mobile',
 *       pwd, invitecode, packId:'', domainurl, phonetype:0, captchaId, track, random, signature, timestamp}
 *       -> {code:0, data:{token JWT}} on success.
 *
 * Signing: `random` = 32-char hex; clean payload (drop '', null, undefined, arrays,
 * track/signature/timestamp), sort keys, MD5(JSON.stringify) uppercase -> signature;
 * timestamp = unix seconds.
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36';
const BG_W = 340;

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex').toUpperCase();

export function webapiSign(payload) {
  const body = { ...payload, random: randomHex(32) };
  const signed = {};
  for (const k of Object.keys(body).sort()) {
    if (k === 'signature' || k === 'track' || k === 'timestamp') continue;
    const v = body[k];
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

function decodeJwt(token) {
  try {
    const part = String(token).split('.')[1];
    if (!part) return {};
    return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch {
    return {};
  }
}

export async function runWebapi(job) {
  const started = Date.now();
  const log = (msg) => { try { job.log?.(`[#${job.index}] ${msg}`); } catch {} };
  let site = null;
  try { site = new URL(job.targetUrl || ''); } catch {}
  const origin = site ? site.origin : '';
  const host = site ? site.host : '';
  let api = String(job.apiOrigin || origin || '').replace(/\/$/, '');

  let phone = randomPhone();
  let password = randomPassword(randInt(10, 12));
  let phonePrefix = '91';
  const inviteCode = String(job.inviteCode || '');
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
    user_name: '',
    url: `${origin}/#/register`,
    screenshot: '',
    duration_ms: 0,
    created_at: new Date().toISOString(),
    adapter: 'webapi',
  };

  let ctx = null;
  let ipPromise = null;
  try {
    const opts = {
      userAgent: UA,
      timeout: 25000,
      ignoreHTTPSErrors: true,
      extraHTTPHeaders: {
        accept: 'application/json, text/plain, */*',
        'accept-language': 'en-IN,en;q=0.9',
        origin,
        referer: `${origin}/`,
        'sec-ch-ua': '"Chromium";v="161", "Google Chrome";v="161", "Not_A Brand";v="24"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
      },
    };
    if (job.proxy) opts.proxy = job.proxy;
    ctx = await pwRequest.newContext(opts);
    // Resolve the exit IP in parallel with the registration calls (saves a full proxy round-trip).
    ipPromise = detectExitIp(ctx).catch(() => 'unknown');
    log(`webapi adapter ready (${api}, ${job.proxy ? 'residential proxy' : 'direct'})`);

    async function post(path, body) {
      const res = await ctx.post(`${api}${path}`, { data: body, headers: { 'content-type': 'application/json' }, timeout: 25000 });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: res.status(), json, text };
    }

    // RegisterState — also confirms the API host is reachable & not WAF-blocked.
    const state = await post('/api/webapi/RegisterState', webapiSign({ language: 0 }));
    if (state.status !== 200 || !state.json) {
      result.message = `RegisterState error: HTTP ${state.status}`;
      log(result.message);
      return finish();
    }
    const st = state.json.data || {};
    log(`RegisterState ok (mobile=${st.registerMobileState}, captcha=${st.isOpenRegisterCaptcha}, invite=${st.isInvitecode})`);

    let phoneAttempts = 0;
    let captchaAttempts = 0;
    let rateRetries = 0;
    const maxPhoneAttempts = 3;
    const maxCaptchaAttempts = 4;

    while (phoneAttempts < maxPhoneAttempts) {
      phoneAttempts++;
      result.phone = phone;
      result.password = password;

      const capRes = await post('/api/webapi/Captcha', webapiSign({ language: 0 }));
      const capJson = capRes.json;
      if (capRes.status !== 200 || !capJson || capJson.code !== 0 || !capJson.data?.captchaId) {
        result.message = `Captcha API error: ${capJson?.msg || `HTTP ${capRes.status}`}`;
        log(result.message);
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

      const userName = `${phonePrefix}${phone}`;
      const regPayload = webapiSign({
        username: userName,
        smsvcode: '',
        registerType: 'mobile',
        pwd: password,
        invitecode: inviteCode,
        packId: '',
        domainurl: host,
        phonetype: 0,
        captchaId,
        track,
      });
      const regRes = await post('/api/webapi/Register', regPayload);
      const reg = regRes.json;
      const msg = String(reg?.msg || `HTTP ${regRes.status}`);
      const code = reg?.code;

      if (regRes.status === 200 && code === 0) {
        const data = reg.data || {};
        const jwt = decodeJwt(data.token);
        result.uid = String(jwt.UserId || jwt.userId || data.userId || data.uid || data.id || '');
        result.nickname = String(jwt.NickName || jwt.nickName || data.nickName || data.nickname || '');
        result.user_name = userName;
        result.status = 'success';
        result.message = 'Account created';
        log(`registered ✔ uid=${result.uid || '?'} nickname=${result.nickname || '?'}`);
        break;
      }

      log(`register rejected: ${msg} (code ${code}, msgCode ${reg?.msgCode})`);

      // Some sites require an SMS/OTP step before the account is created — report
      // it as otp_required (like the browser worker) instead of a plain failure.
      if (/sms.{0,24}code.{0,24}(can'?t be null|required|empty|invalid)|verification code.{0,24}(can'?t be null|required)|otp/i.test(msg)) {
        result.status = 'otp_required';
        result.message = `OTP / verification required: ${msg}`;
        log(`OTP required — ${msg}`);
        break;
      }

      if (/^phone number is wrong$/i.test(msg.trim()) && phonePrefix === '91') {
        phonePrefix = '92';
        phoneAttempts = Math.max(0, phoneAttempts - 1);
        phone = randomPhone();
        password = randomPassword(randInt(10, 12));
        log(`phone number rejected — retrying with +${phonePrefix} prefix`);
        await sleep(rand(500, 1000));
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
      if (/slider|captcha|verification timed out/i.test(msg)) {
        result.message = msg;
        if (captchaAttempts >= maxCaptchaAttempts) break;
        await sleep(rand(800, 1600));
        continue;
      }
      if (/already (been )?registered|has been registered|already exists/i.test(msg)) {
        result.message = msg;
        if (phoneAttempts >= maxPhoneAttempts) break;
        phone = randomPhone();
        password = randomPassword(randInt(10, 12));
        log('number already registered — trying a fresh number');
        await sleep(rand(600, 1200));
        continue;
      }
      // Invalid invite code / other rejection: no point retrying the same payload.
      result.message = msg;
      break;
    }
  } catch (err) {
    result.status = 'failed';
    result.message = `Adapter error: ${String(err?.message || err).split('\n')[0].slice(0, 180)}`;
    log(result.message);
  }
  return finish();

  async function finish() {
    if (ipPromise) {
      try {
        const ip = await Promise.race([ipPromise, sleep(1500).then(() => 'unknown')]);
        if (ip && ip !== 'unknown') result.ip = ip;
      } catch {}
    }
    try { if (ctx) await ctx.dispose().catch(() => {}); } catch {}
    result.duration_ms = Date.now() - started;
    return result;
  }
}
