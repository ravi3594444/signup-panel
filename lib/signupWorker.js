import fs from 'node:fs';
import path from 'node:path';
import { getBrowser } from './browser.js';
import { config } from './config.js';
import { cacheLookup, cacheStore } from './browserCache.js';
import { buildContextOptions, STEALTH_SCRIPT } from './stealth.js';
import { solveCaptchaIfPresent, hasVisibleCaptcha } from './captcha.js';
import { shotsDirPath } from './store.js';
import {
  sleep, rand, randInt, randomPhone, randomPassword, randomDigits, humanClick, humanType,
} from './human.js';

const PASSWORD_RE = /pass(word|wd|code)?|pwd|密码/i;
const INVITE_RE = /invit|referr|promo|推荐|邀请/i;
const PHONE_RE = /phone|mobile|tel|whatsapp|手机|号码|contact/i;
const EMAIL_RE = /e-?mail/i;
const OTP_RE = /(^|[^a-z])(otp|verification|sms|code|验证码)([^a-z]|$)/i;

const SUBMIT_RE = /^(register( now)?|sign\s*up|signup|create (an |your )?account|create account|join( now| free)?|get started( free)?|submit|register\/sign\s*up|登录|注册|立即注册|免费注册|完成注册|提交)$/i;

/* ------------------------------------------------------------------ */
/* Page helpers                                                        */
/* ------------------------------------------------------------------ */

// Human-like pause between steps, scaled down when Fast browser mode is on.
const pause = (min, max) => sleep(rand(min, max) * (config.browserFast ? 0.45 : 1));
const poll = (ms) => sleep(config.browserFast ? Math.round(ms * 0.62) : ms);

async function settle(page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 4000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: config.browserFast ? 2500 : 4500 }).catch(() => {});
}

async function gotoWithRetry(page, url, log) {
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 50000 });
      return;
    } catch (err) {
      lastErr = err;
      log(`navigation attempt ${attempt} failed: ${String(err.message || err).split('\n')[0].slice(0, 120)}`);
      await sleep(1500);
    }
  }
  throw lastErr;
}

async function dismissOverlays(page) {
  try {
    const clicked = await page.evaluate(() => {
      const vis = (el) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 4 && r.height > 4 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
      };
      const accept = /^(accept( all)?( cookies)?|allow all( cookies)?|i agree|got it|ok(ay)?|同意|接受)$/i;
      const els = [...document.querySelectorAll('button, [role="button"], a')].filter(vis);
      for (const el of els.slice(0, 40)) {
        const txt = (el.innerText || el.textContent || '').trim();
        if (txt.length <= 22 && accept.test(txt)) {
          el.click();
          return txt;
        }
      }
      return null;
    });
    if (clicked) {
      await sleep(rand(400, 800));
      return clicked;
    }
  } catch {}
  return null;
}

async function pageState(page) {
  return page.evaluate(() => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
    };
    const inputs = [...document.querySelectorAll('input')].filter(vis).filter((el) => !['hidden', 'submit', 'button', 'checkbox', 'radio', 'file', 'image'].includes((el.type || '').toLowerCase()) && !el.disabled && !el.readOnly);
    const pw = inputs.filter((el) => {
      const hint = `${el.type} ${el.name} ${el.id} ${el.placeholder} ${el.getAttribute('aria-label') || ''} ${el.className}`;
      return (el.type || '').toLowerCase() === 'password' || /pass(word|wd)?|pwd/i.test(hint);
    });
    const bodyText = (document.body.innerText || '').replace(/\s+/g, ' ').trim();
    const captcha = ['.captcha_handler', '.slider-handle', '.geetest_slider_button', '.nc_iconfont.btn_slide', '#nc_1_n1z', '.verify-move-block'].some((s) => [...document.querySelectorAll(s)].some(vis));
    return {
      url: location.href,
      path: location.pathname + location.hash,
      passwordVisible: pw.length > 0,
      inputCount: inputs.length,
      anyInputVisible: inputs.length > 0,
      captchaVisible: captcha,
      bodySnippet: bodyText.slice(0, 1200),
    };
  }).catch(() => ({ url: page.url(), path: '', passwordVisible: false, inputCount: 0, anyInputVisible: false, captchaVisible: false, bodySnippet: '' }));
}

async function waitAfterClick(page, apiMessages, before, maxMs = 5000) {
  const start = Date.now();
  let captchaHint = false;
  while (Date.now() - start < maxMs) {
    await poll(450);
    const st = await pageState(page);
    if (st.captchaVisible) return { kind: 'captcha', st };
    if (!st.passwordVisible) return { kind: 'left', st };
    const fresh = apiMessages.slice(before);
    if (fresh.length) {
      if (fresh.some((m) => /captcha|slider/i.test(m.msg)) && !captchaHint) {
        captchaHint = true;
        continue; // give the slider a moment to render
      }
      return { kind: 'api', st: await pageState(page) };
    }
    if (captchaHint && Date.now() - start > (config.browserFast ? 1700 : 2600)) return { kind: 'none', st };
  }
  return { kind: 'none', st: await pageState(page) };
}

async function isOnSignupForm(page) {
  return page.evaluate(() => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
    };
    const pwInputs = [...document.querySelectorAll('input')].filter(vis).filter((el) => {
      const hint = `${el.type} ${el.name} ${el.id} ${el.placeholder} ${el.className}`;
      return (el.type || '').toLowerCase() === 'password' || /pass(word|wd)?|pwd/i.test(hint);
    });
    if (!pwInputs.length) return false;
    let scope = pwInputs[0].closest('form');
    if (!scope) {
      let p = pwInputs[0].parentElement;
      for (let i = 0; p && i < 6; i++, p = p.parentElement) {
        const t = (p.innerText || '').trim();
        if (t.length > 20 && t.length < 2500) scope = p;
      }
    }
    const text = scope ? (scope.innerText || '') : (document.body.innerText || '');
    const hasSignupWords = /register|sign\s*up|signup|create (an? )?account|invit|referr|注册|邀请/i.test(text);
    const hasLoginOnly = /log\s*in|sign\s*in|password login/i.test(text) && !hasSignupWords;
    if (hasLoginOnly) return false;
    return true;
  }).catch(() => false);
}

/* ------------------------------------------------------------------ */
/* Signup page discovery                                               */
/* ------------------------------------------------------------------ */

async function waitForSignupForm(page, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isOnSignupForm(page)) return true;
    const st = await pageState(page);
    if (st.inputCount > 0 && st.passwordVisible) return true;
    await poll(450);
  }
  return false;
}

async function clickSignupEntry(page, log) {
  const strongRe = /^(register|sign\s*up|signup|create (an |your )?account|join( now| free)?|open account|免费注册|立即注册|注册)$/i;
  const softRe = /^(register|sign\s*up|signup|create account|register now|join now)\b/i;
  const candidates = await page.evaluate(({ strongSrc, softSrc }) => {
    const strongRe = new RegExp(strongSrc, 'i');
    const softRe = new RegExp(softSrc, 'i');
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
    };
    document.querySelectorAll('[data-sp-entry]').forEach((el) => el.removeAttribute('data-sp-entry'));
    const out = [];
    const consider = (el, native) => {
      // The catch-all leaf pass below also visits native <button>/<a> elements
      // whose only child is text — never re-tag an element (a second tag would
      // overwrite the first index and leave a dangling candidate behind).
      if (el.hasAttribute('data-sp-entry')) return;
      const txt = (el.innerText || el.textContent || el.value || '').replace(/\s+/g, ' ').trim();
      const href = el.getAttribute('href') || '';
      let score = 0;
      if (strongRe.test(txt)) score = native ? 3 : 2;
      else if (native && softRe.test(txt) && txt.length < 32) score = 2;
      else if (native && txt.length < 24 && /register|signup|sign-up/i.test(href)) score = 2;
      if (score && !/login|log in|sign in|download|app|google|facebook|apple/i.test(txt)) {
        const r = el.getBoundingClientRect();
        const idx = out.length;
        el.setAttribute('data-sp-entry', String(idx));
        out.push({ i: idx, txt, href, score, y: r.y, x: r.x });
      }
    };
    [...document.querySelectorAll('a, button, [role="button"]')].filter(vis).forEach((el) => consider(el, true));
    // Some SPA headers/navs render "Register" as a clickable <div>/<span> or custom
    // element (Vue nav-btn, uni-app <uni-view class="register-btn">). Any visible
    // leaf element with a short register/sign-up label is a candidate.
    [...document.querySelectorAll('*')].filter((el) => el.children.length === 0 && !/^(script|style|noscript|title|meta|head)$/i.test(el.tagName) && !el.closest('form')).filter(vis).forEach((el) => consider(el, false));
    out.sort((a, b) => b.score - a.score || a.y - b.y || a.x - b.x);
    return out;
  }, { strongSrc: strongRe.source, softSrc: softRe.source }).catch(() => []);

  for (const c of candidates.slice(0, 6)) {
    try {
      const el = page.locator(`[data-sp-entry="${c.i}"]`).first();
      log(`clicking "${c.txt || c.href}"`);
      await humanClick(page, el);
      await pause(1600, 2600);
      await settle(page);
      if (await waitForSignupForm(page, config.browserFast ? 3500 : 6000)) return true;
      // modal with register tab: if still home, maybe a modal opened with another "Register" tab
      const st = await pageState(page);
      if (st.inputCount > 0 && st.passwordVisible) return true;
    } catch (err) {
      log(`signup entry click failed: ${String(err.message || err).split('\n')[0].slice(0, 80)}`);
    }
  }
  return false;
}

async function tryDirectSignupPaths(page, log) {
  const startUrl = page.url();
  let origin;
  try { origin = new URL(startUrl).origin; } catch { return false; }
  const paths = ['/register', '/signup', '/sign-up', '/join', '/#/register', '/#/signup', '/register.html', '/signup.html'];
  for (const p of paths) {
    try {
      await page.goto(origin + p, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await pause(1400, 2200);
      await settle(page);
      if (await waitForSignupForm(page, config.browserFast ? 2200 : 3500)) { log(`found signup form at ${p}`); return true; }
    } catch {}
  }
  try { await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 25000 }); } catch {}
  return false;
}

async function ensureSignupForm(page, job, log) {
  if (await isOnSignupForm(page)) return true;
  if (await clickSignupEntry(page, log)) return true;
  // preset signup URL
  if (job.signupUrl && job.signupUrl !== job.targetUrl) {
    try {
      log(`opening preset signup URL ${job.signupUrl}`);
      await page.goto(job.signupUrl, { waitUntil: 'domcontentloaded', timeout: 40000 });
      await pause(1300, 2200);
      await settle(page);
      if (await isOnSignupForm(page)) return true;
      if (await clickSignupEntry(page, log)) return true;
    } catch {}
  }
  await tryDirectSignupPaths(page, log);
  return await isOnSignupForm(page);
}

/* ------------------------------------------------------------------ */
/* Form mapping + filling                                              */
/* ------------------------------------------------------------------ */

async function mapInputs(page) {
  return page.locator('input').evaluateAll((els) => els.map((el, i) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    const visible = r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
    return {
      i,
      visible,
      type: (el.type || 'text').toLowerCase(),
      name: el.name || '',
      id: el.id || '',
      placeholder: el.placeholder || '',
      aria: el.getAttribute('aria-label') || '',
      autocomplete: el.getAttribute('autocomplete') || '',
      className: String(el.className || ''),
      maxlength: el.getAttribute('maxlength') || '',
      disabled: !!el.disabled,
      readOnly: !!el.readOnly,
      value: el.value || '',
      // custom UI kits (uni-app, Vant…) render the label as a sibling element
      // instead of a placeholder attribute — borrow the nearest short row text.
      nearby: el.placeholder ? '' : (() => {
        let p = el.parentElement;
        for (let d = 0; p && d < 4; d++, p = p.parentElement) {
          const t = (p.innerText || '').replace(/\s+/g, ' ').trim();
          if (t) return t.length <= 60 ? t : '';
        }
        return '';
      })(),
    };
  })).catch(() => []);
}

function hintOf(f) {
  return `${f.type} ${f.name} ${f.id} ${f.placeholder} ${f.aria} ${f.autocomplete} ${f.className} ${f.nearby || ''}`;
}

async function fillFormFields(page, creds, log) {
  const inputs = await mapInputs(page);
  const usable = inputs.filter((f) => f.visible && !f.disabled && !f.readOnly && !['hidden', 'submit', 'button', 'checkbox', 'radio', 'file', 'image', 'search'].includes(f.type));
  const pwFields = [];
  const inviteFields = [];
  const phoneFields = [];
  const emailFields = [];
  const otpFields = [];
  for (const f of usable) {
    const h = hintOf(f);
    const isPw = f.type === 'password' || PASSWORD_RE.test(h);
    if (isPw) { pwFields.push(f); continue; }
    if (INVITE_RE.test(h) && !/password/i.test(h)) { inviteFields.push(f); continue; }
    if (f.type === 'email' || EMAIL_RE.test(h)) { emailFields.push(f); continue; }
    if (OTP_RE.test(h) && !/invite|referr|promo|country|area|postal|zip|coupon/i.test(h)) { otpFields.push(f); continue; }
    if (f.type === 'tel' || PHONE_RE.test(h) || ['text', 'number', ''].includes(f.type)) phoneFields.push(f);
  }
  // Prefer explicit phone hints / tel inputs
  const explicitPhone = phoneFields.filter((f) => f.type === 'tel' || PHONE_RE.test(hintOf(f)));
  let phoneField = explicitPhone[0] || null;
  if (!phoneField && !emailFields.length && phoneFields.length) phoneField = phoneFields[0];

  let filled = 0;
  // phone / identifier
  if (phoneField) {
    const loc = page.locator('input').nth(phoneField.i);
    const cur = await loc.inputValue().catch(() => '');
    if (!cur.trim()) {
      log(`filling phone (${phoneField.placeholder || phoneField.name || phoneField.type || 'field'})`);
      await humanType(loc, creds.phone);
      filled++;
    }
  } else if (emailFields.length) {
    const loc = page.locator('input').nth(emailFields[0].i);
    const cur = await loc.inputValue().catch(() => '');
    if (!cur.trim()) {
      creds.email = creds.email || `signup${randomDigits(9)}@example.com`;
      log(`filling email (${creds.email})`);
      await humanType(loc, creds.email);
      filled++;
    }
  }
  // passwords (including fake-password text inputs); fill every password-like field with the same value
  for (const f of pwFields) {
    const loc = page.locator('input').nth(f.i);
    await humanType(loc, creds.password);
    filled++;
  }
  if (pwFields.length) log(`filling ${pwFields.length} password field(s)`);
  // invite code
  if (inviteFields.length && creds.inviteCode) {
    const loc = page.locator('input').nth(inviteFields[0].i);
    const cur = await loc.inputValue().catch(() => '');
    if (!cur.trim()) {
      log('filling invitation code');
      await humanType(loc, creds.inviteCode);
      filled++;
    }
  }
  if (otpFields.length) {
    creds.hasOtpField = true;
    log('OTP / verification code field detected (left empty)');
  }

  // check visible unchecked checkboxes (terms & conditions)
  const checkboxes = page.locator('input[type="checkbox"]');
  const cbCount = await checkboxes.count().catch(() => 0);
  for (let i = 0; i < cbCount; i++) {
    const cb = checkboxes.nth(i);
    try {
      if (!(await cb.isVisible()) || (await cb.isChecked())) continue;
      await cb.check({ force: true, timeout: 1500 });
      filled++;
    } catch {}
  }
  // Custom (non-input) agreement checkboxes, e.g. Vant's <div role="checkbox" aria-checked="false">.
  const roleBoxes = page.locator('[role="checkbox"], [role="switch"]');
  const rbCount = await roleBoxes.count().catch(() => 0);
  let roleBoxesChecked = false;
  for (let i = 0; i < rbCount; i++) {
    const rb = roleBoxes.nth(i);
    try {
      if (!(await rb.isVisible())) continue;
      const checked = await rb.getAttribute('aria-checked').catch(() => null);
      if (checked === 'true') continue;
      const label = ((await rb.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      await rb.click({ force: true, timeout: 1500 });
      log(`checked agreement${label ? ` (${label})` : ''}`);
      filled++;
      roleBoxesChecked = true;
    } catch {}
  }

  // Custom agreement toggles styled as plain elements (uni-app / Vant / uView:
  // "I have read and agree 【Privacy Agreement】" rendered as <uni-label class="checkbox-container">).
  if (!roleBoxesChecked && !creds.agreed) {
    try {
      const agreeText = await page.evaluate(() => {
        const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0; };
        const sels = ['uni-label.checkbox-container', 'uni-checkbox', '.u-checkbox', '.van-checkbox', '.van-checkbox__icon', '[class*="agree" i] [class*="check" i]', '[class*="terms" i] [class*="check" i]'];
        for (const s of sels) {
          for (const el of document.querySelectorAll(s)) {
            if (!vis(el) || el.children.length > 4) continue;
            const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
            if (!/read|agree|terms|privacy|同意|协议/i.test(txt)) continue;
            const cls = String(el.className || '');
            if (/checked|active|selected/i.test(cls) || el.querySelector('[class*="checked" i]')) continue;
            el.click();
            return txt.slice(0, 60);
          }
        }
        return null;
      });
      if (agreeText) { log(`checked agreement (${agreeText})`); filled++; creds.agreed = true; }
    } catch {}
  }

  return { foundAnything: filled > 0, phoneField, pwFields, inviteFields, otpFields, emailFields };
}

async function clickSubmit(page, log) {
  const candidates = await page.evaluate(() => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
    };
    const els = [...document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"], uni-button, uni-view, a, div, span')];
    return els.map((el, i) => {
      const txt = (el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      return { i, text: txt, visible: vis(el), disabled: !!el.disabled, type: (el.getAttribute('type') || '').toLowerCase() };
    }).filter((c) => c.visible && c.text && !c.disabled);
  }).catch(() => []);
  const submitRe = SUBMIT_RE;
  const badRe = /log\s*in|login|sign\s*in|password login|google|facebook|apple|download|app\b|cancel|back|close/i;
  let picks = candidates.filter((c) => submitRe.test(c.text) && !badRe.test(c.text));
  if (!picks.length) picks = candidates.filter((c) => /register|sign\s*up|signup|create account/i.test(c.text) && !badRe.test(c.text) && c.text.length < 30);
  if (!picks.length) {
    // lone type=submit button fallback
    picks = candidates.filter((c) => c.type === 'submit' && !badRe.test(c.text));
  }
  if (!picks.length) return false;
  const chosen = picks[picks.length - 1];
  log(`clicking submit "${chosen.text}"`);
  const loc = page.locator('button, input[type="submit"], input[type="button"], [role="button"], uni-button, uni-view, a, div, span').nth(chosen.i);
  try {
    await humanClick(page, loc);
  } catch (err) {
    try { await loc.click({ force: true, timeout: 5000 }); } catch { return false; }
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Outcome detection                                                   */
/* ------------------------------------------------------------------ */

async function collectVisibleMessages(page) {
  return page.evaluate(() => {
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
    };
    // Prioritise real toasts/errors over static helper "tip" texts (e.g. phone format hints).
    const groups = [
      [3, '[role="alert"], [class*="toast" i], [class*="error" i], [class*="invalid" i], [class*="fail" i]'],
      [2, '[class*="message" i], [class*="notice" i], [class*="warn" i]'],
      [1, '[class*="tip" i]'],
    ];
    const seen = new Map();
    for (const [prio, sels] of groups) {
      for (const el of document.querySelectorAll(sels)) {
        if (!vis(el)) continue;
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
        if (!t || t.length > 180) continue;
        const prev = seen.get(t);
        if (prev === undefined || prio > prev) seen.set(t, prio);
      }
    }
    return [...seen].map(([t, prio]) => ({ t, prio }));
  }).catch(() => []);
}

async function detectOutcome(page, apiMessages, pageErrors, beforeCount) {
  const st = await pageState(page);
  const text = st.bodySnippet.toLowerCase();
  const msgsAll = (await collectVisibleMessages(page)).filter((m) => !(/captcha|slider/i.test(m.t) && !st.captchaVisible));
  const topPrio = msgsAll.reduce((mx, m) => Math.max(mx, m.prio), 0);
  const newApi = apiMessages.slice(beforeCount).map((m) => m.msg);
  const newErrApi = newApi.filter((m) => !/captcha|slider/i.test(m));
  // When the API already reported something meaningful, ignore static helper
  // "tip" texts (e.g. "The phone number cannot start with 0…") that linger on the form.
  const meaningfulApi = newErrApi.filter((m) => !/^succeed$/i.test(String(m).trim()));
  const toasts = msgsAll
    .filter((m) => m.prio === topPrio && (m.prio > 1 || meaningfulApi.length === 0))
    .map((m) => m.t);
  const allMsgs = [...toasts, ...newErrApi];
  const msgBlob = allMsgs.join(' | ');
  const msgLower = msgBlob.toLowerCase();
  const otpAsk = /please enter (the )?(phone |sms |mobile |e-?mail )?verification code|enter (the )?(otp|verification code|sms code)|verification code.{0,24}(cannot be empty|is required|required)|please enter otp/i.test(msgLower);

  const errorPatterns = [
    [/already (been )?registered|has been registered|already exists|already been registered|account exists|already in use|already taken|已被注册|已注册/, 'Account already exists'],
    [/captcha|slider/i, 'Captcha not accepted'],
    [/invit|referr/i, 'Invite code rejected'],
    [/password/i, 'Password rejected'],
    [/phone|mobile|number/i, 'Phone number rejected'],
    [/too (short|long)|at least|at most|minimum|maximum|format/i, 'Validation error'],
    [/invalid|incorrect|wrong|expired|not match|mismatch|does not match|failed|error|required|not found|not exist|denied|blocked|limit/i, 'Signup rejected'],
  ];
  let errorMsg = null;
  for (const [re, label] of errorPatterns) {
    if (re.test(msgLower)) {
      errorMsg = msgBlob.slice(0, 180) || label;
      break;
    }
  }
  // Some sites render errors as plain text without special classes
  if (!errorMsg) {
    const plain = text.match(/(already (been )?registered|has been registered|account already exists|invitation code (is )?(invalid|not exist|expired)|invalid invitation|incorrect password|invalid phone|invalid mobile|wrong password|verification code (is )?(invalid|expired)|please enter (a )?valid)/i);
    if (plain) errorMsg = plain[0];
  }

  const strongSuccess = /registration (successful|success|complete)|registered successfully|successfully registered|account (has been |was )?created|created successfully|注册成功|registration completed/.test(text)
    || /registration (successful|success|complete)|registered successfully|successfully registered|account created|注册成功/.test(msgLower);
  const otpText = /enter (the )?(otp|verification code)|verification code (has been )?sent|we (have )?sent (a |an )?(code|otp)|otp (has been )?sent|verify your (mobile|phone|number|email)|check your (sms|messages|inbox|phone)|enter verification code|请输入验证码|验证码已发送/.test(text) || /otp|verification code/.test(msgLower);

  const urlObj = (() => { try { return new URL(st.url); } catch { return null; } })();
  const leftSignupPath = urlObj ? !/register|signup|sign-up|join/i.test(urlObj.pathname + urlObj.hash) : false;

  if (strongSuccess && !errorMsg) {
    if (otpText && !/welcome|logged in|logout|dashboard|deposit|wallet/.test(text)) {
      return { status: 'otp_required', message: 'Account created — OTP/verification step required' };
    }
    return { status: 'success', message: 'Account created' };
  }
  if (otpText && !st.passwordVisible) {
    return { status: 'otp_required', message: 'OTP / verification required' };
  }
  if (errorMsg) {
    // The site is asking for the SMS / OTP code (field left empty by design) → OTP step required.
    if (otpAsk && !/captcha|slider/i.test(msgLower)) return { status: 'otp_required', message: `OTP / verification required: ${msgBlob.slice(0, 120)}` };
    // If a stale error toast from a previous attempt is still visible alongside a success redirect, trust navigation
    if (!st.passwordVisible && leftSignupPath && /welcome|logout|my account|profile|wallet|deposit|dashboard/i.test(text)) {
      return { status: 'success', message: 'Account created (redirected)' };
    }
    return { status: 'failed', message: errorMsg };
  }
  if (!st.passwordVisible && leftSignupPath) {
    if (/welcome|logout|my account|profile|wallet|deposit|dashboard|congratulation/i.test(text)) {
      return { status: 'success', message: 'Account created (redirected)' };
    }
    return { status: 'success', message: 'Redirected after submit' };
  }
  if (pageErrors.length && !st.passwordVisible) {
    return { status: 'inconclusive', message: '' };
  }
  return { status: 'inconclusive', message: '' };
}

/* ------------------------------------------------------------------ */
/* Exit IP detection                                                   */
/* ------------------------------------------------------------------ */

async function detectExitIp(ctx) {
  for (const url of ['https://api.ipify.org?format=json', 'https://ip.decodo.com/json']) {
    try {
      const res = await ctx.request.get(url, { timeout: 9000, failOnStatusCode: false });
      if (!res.ok()) continue;
      const j = await res.json();
      const ip = j.ip || j.query || j.origin || j.address;
      if (ip) return String(ip).split(',')[0].trim();
    } catch {}
  }
  return 'unknown';
}

async function takeShot(page, orderId, index) {
  try {
    const dir = shotsDirPath();
    fs.mkdirSync(dir, { recursive: true });
    const name = `${String(orderId).slice(0, 8)}-${index}-${Date.now()}.png`;
    await page.screenshot({ path: path.join(dir, name), fullPage: false, timeout: 10000 });
    return `/shots/${name}`;
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------------ */
/* Main worker entry                                                   */
/* ------------------------------------------------------------------ */

export async function runSignup(job) {
  const started = Date.now();
  const log = (msg) => { try { job.log?.(`[#${job.index}] ${msg}`); } catch {} };
  const phone = randomPhone();
  const password = randomPassword();
  const result = {
    index: job.index,
    phone,
    password,
    invite_code: job.inviteCode || '',
    ip: 'unknown',
    status: 'failed',
    message: '',
    url: '',
    screenshot: '',
    duration_ms: 0,
    created_at: new Date().toISOString(),
  };
  let ctx = null;
  let page = null;
  let skippedHeavy = 0;
  let cacheHits = 0;
  let cacheSavedBytes = 0;
  let cacheStoredBytes = 0;
  const apiMessages = [];
  const pageErrors = [];
  let settleCount = 0;

  try {
    const browser = await getBrowser();
    ctx = await browser.newContext(buildContextOptions(job.proxy || null));
    await ctx.addInitScript({ content: STEALTH_SCRIPT });
    result.ip = await detectExitIp(ctx);
    log(`session ready (exit IP ${result.ip})`);

    page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.setDefaultNavigationTimeout(50000);

    // Light mode: skip heavy resources (images other than captcha-like ones,
    // fonts and media) so a browser signup transfers a fraction of the data.
    // Asset cache: JS/CSS (and kept images) are stored locally on first load and
    // replayed from disk for every later signup — regardless of proxy IP — so
    // the big app bundle crosses the residential proxy only once.
    if (config.browserLight || config.browserCache) {
      await page.route('**/*', async (route) => {
        try {
          const req = route.request();
          const type = req.resourceType();
          const u = req.url();
          if (config.browserLight) {
            if (type === 'media' || type === 'font') { skippedHeavy++; return route.abort(); }
            if (type === 'image') {
              const keep = /^data:|^blob:/i.test(u) || /captcha|slider|verify|puzzle|jigsaw|rotate|piece|geetest|background/i.test(u);
              if (!keep) { skippedHeavy++; return route.abort(); }
            }
          }
          const cacheable = config.browserCache && req.method() === 'GET' && /^https?:/i.test(u) && ['script', 'stylesheet', 'image', 'font'].includes(type);
          if (cacheable) {
            const hit = cacheLookup(u);
            if (hit) {
              cacheHits++;
              cacheSavedBytes += hit.size || 0;
              return route.fulfill({
                status: hit.status || 200,
                headers: { 'content-type': hit.ct || 'application/octet-stream', ...(hit.acao ? { 'access-control-allow-origin': hit.acao } : {}) },
                body: hit.body,
              });
            }
            const resp = await route.fetch();
            const body = await resp.body();
            const h = resp.headers();
            const ct = h['content-type'] || '';
            const acao = h['access-control-allow-origin'] || '';
            if (resp.ok() && body.length) {
              cacheStore(u, { status: resp.status(), ct, acao, body });
              cacheStoredBytes += body.length;
            }
            return route.fulfill({
              status: resp.status(),
              headers: { 'content-type': ct || 'application/octet-stream', ...(acao ? { 'access-control-allow-origin': acao } : {}) },
              body,
            });
          }
        } catch {}
        return route.continue();
      });
    }

    page.on('response', async (res) => {
      try {
        const req = res.request();
        if (!['xhr', 'fetch'].includes(req.resourceType())) return;
        if (!/register|signup|sign-up|user|auth|account|captcha|verify/i.test(res.url())) return;
        const ct = res.headers()['content-type'] || '';
        if (!ct.includes('json')) return;
        const j = await res.json();
        const msg = j?.msg || j?.message || j?.error || j?.data?.msg || j?.Msg || '';
        if (msg) {
          apiMessages.push({ url: res.url(), msg: String(msg).slice(0, 200), code: j?.code, at: Date.now() });
          if (settleCount > 0) log(`api: ${String(msg).slice(0, 100)}`);
        }
      } catch {}
    });
    page.on('pageerror', (e) => pageErrors.push(String(e?.message || e).slice(0, 200)));

    log(`opening ${job.targetUrl}`);
    await gotoWithRetry(page, job.targetUrl, log);
    await pause(1300, 2400);
    await settle(page);
    settleCount = 1;
    await dismissOverlays(page);

    const onForm = await ensureSignupForm(page, job, log);
    if (!onForm) log('signup form not clearly detected, will still try to map fields');
    else log('signup form ready');

    const creds = { phone, password, inviteCode: job.inviteCode || '' };
    let outcome = { status: 'inconclusive', message: '' };
    let outcomeDetail = '';

    for (let step = 1; step <= 3; step++) {
      const before = apiMessages.length;
      const filled = await fillFormFields(page, creds, log);
      if (!filled.foundAnything) {
        outcome = { status: 'failed', message: 'No signup form fields found on page' };
        break;
      }
      if (creds.email) result.email = creds.email;

      // Some sites show the slider before the first submit and auto-submit once it passes.
      const preCap = await solveCaptchaIfPresent(page, log);
      if (preCap.seen) {
        log('captcha handled before submit');
        await pause(1700, 2500);
        await settle(page);
        await pause(500, 900);
        const stPre = await pageState(page);
        if (!stPre.passwordVisible) {
          outcome = await detectOutcome(page, apiMessages, pageErrors, before);
          const lastMsgsPre = apiMessages.slice(before).map((m) => m.msg).filter((m) => !/captcha|slider/i.test(m));
          outcomeDetail = outcome.message || lastMsgsPre[lastMsgsPre.length - 1] || '';
          log(`step ${step}: ${outcome.status}${outcomeDetail ? ' — ' + outcomeDetail : ''}`);
          if (outcome.status !== 'inconclusive') break;
        }
      }

      const clicked = await clickSubmit(page, log);
      if (!clicked) {
        outcome = await detectOutcome(page, apiMessages, pageErrors, before);
        const lastMsgsNoBtn = apiMessages.slice(before).map((m) => m.msg).filter((m) => !/captcha|slider/i.test(m));
        outcomeDetail = outcome.message || lastMsgsNoBtn[lastMsgsNoBtn.length - 1] || '';
        if (outcome.status === 'inconclusive') outcome = { status: 'failed', message: outcomeDetail || 'No signup/submit button found' };
        log(`step ${step}: ${outcome.status}${outcome.message ? ' — ' + outcome.message : ''}`);
        break;
      }
      await waitAfterClick(page, apiMessages, before, config.browserFast ? 3500 : 5000);

      // Common case: clicking Register triggers the slider captcha (13L etc.)
      const capAfter = await solveCaptchaIfPresent(page, log);
      if (capAfter.seen) {
        await pause(2700, 3500);
        await settle(page);
        const stNow = await pageState(page);
        const fresh = apiMessages.slice(before).filter((m) => !/captcha|slider/i.test(m.msg));
        // Sites usually auto-resubmit after the captcha passes. If nothing happened, submit again.
        if (stNow.passwordVisible && fresh.length === 0) {
          log('no auto-resubmit detected — clicking submit again');
          await clickSubmit(page, log);
          await pause(2600, 3600);
          await settle(page);
        }
      }
      outcome = await detectOutcome(page, apiMessages, pageErrors, before);
      const lastMsgs = apiMessages.slice(before).map((m) => m.msg).filter((m) => !/captcha|slider/i.test(m));
      outcomeDetail = outcome.message || lastMsgs[lastMsgs.length - 1] || '';
      log(`step ${step}: ${outcome.status}${outcomeDetail ? ' — ' + outcomeDetail : ''}`);
      if (outcome.status !== 'inconclusive') break;

      // Multi-step form? If a fresh password/phone form is still there, try another pass.
      const st = await pageState(page);
      if (!st.passwordVisible && !st.anyInputVisible) break;
    }

    if (outcome.status === 'success') {
      result.status = 'success';
      result.message = outcome.message || 'Account created';
    } else if (outcome.status === 'otp_required') {
      result.status = 'otp_required';
      result.message = outcome.message || 'OTP verification required';
      result.screenshot = await takeShot(page, job.orderId, job.index);
    } else if (outcome.status === 'failed') {
      result.status = 'failed';
      result.message = outcome.message || 'Signup failed';
      result.screenshot = await takeShot(page, job.orderId, job.index);
    } else {
      result.status = 'failed';
      const lastApi = apiMessages.slice(-1)[0]?.msg;
      result.message = outcomeDetail || lastApi || 'Could not confirm registration';
      result.screenshot = await takeShot(page, job.orderId, job.index);
    }
    result.url = page.url();
  } catch (err) {
    result.status = 'failed';
    result.message = `Worker error: ${String(err?.message || err).split('\n')[0].slice(0, 180)}`;
    log(result.message);
    if (page) result.screenshot = await takeShot(page, job.orderId, job.index);
  } finally {
    result.duration_ms = Date.now() - started;
    result.email = result.email || undefined;
    if (skippedHeavy) log(`light mode skipped ${skippedHeavy} heavy request(s) (images/fonts/media)`);
    if (config.browserCache && (cacheHits || cacheStoredBytes)) {
      log(`browser cache: ${cacheHits} hit(s) served locally (~${Math.round(cacheSavedBytes / 1024)} KB saved), ~${Math.round(cacheStoredBytes / 1024)} KB fresh via proxy`);
    }
    try { if (ctx) await ctx.close(); } catch {}
  }
  return result;
}
