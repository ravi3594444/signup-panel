import { PNG } from 'pngjs';
import { config } from './config.js';
import { sleep, rand, randInt, smoothDrag } from './human.js';

/* ------------------------------------------------------------------ */
/* Image helpers                                                       */
/* ------------------------------------------------------------------ */

function pngFromDataUrl(src) {
  if (!src || !src.startsWith('data:image/png')) return null;
  const b64 = src.slice(src.indexOf(',') + 1);
  return PNG.sync.read(Buffer.from(b64, 'base64'));
}

function luminance(png) {
  const out = new Float32Array(png.width * png.height);
  for (let i = 0, p = 0; i < png.data.length; i += 4, p++) {
    out[p] = 0.299 * png.data[i] + 0.587 * png.data[i + 1] + 0.114 * png.data[i + 2];
  }
  return out;
}

/**
 * Finds the horizontal shift (in background-image pixels) at which the slider
 * puzzle piece best matches the background image. Uses normalized correlation
 * of horizontal luminance gradients over the piece's opaque pixels.
 */
export function computePuzzleShift(bgPng, slPng) {
  if (!bgPng || !slPng) return null;
  if (slPng.width > bgPng.width || slPng.height > bgPng.height) return null;
  const bgLum = luminance(bgPng);
  const slLum = luminance(slPng);
  let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1, opaque = 0;
  for (let y = 0; y < slPng.height; y++) {
    for (let x = 0; x < slPng.width; x++) {
      const a = slPng.data[(y * slPng.width + x) * 4 + 3];
      if (a > 200) {
        opaque++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (opaque < 200) return null;
  const y0 = Math.max(minY, 1), y1 = Math.min(maxY, slPng.height - 2);
  const x0 = Math.max(minX, 1), x1 = Math.min(maxX, slPng.width - 2);
  let best = { x: 0, ncc: -4 };
  for (let X = 0; X <= bgPng.width - slPng.width; X++) {
    let n = 0;
    // gradient correlation
    let gx = 0, gy = 0, gxy = 0, gxx = 0, gyy = 0;
    // luminance correlation
    let lx = 0, ly = 0, lxy = 0, lxx = 0, lyy = 0;
    for (let y = y0; y <= y1; y += 2) {
      const rowS = y * slPng.width;
      const rowB = y * bgPng.width;
      for (let x = x0; x <= x1; x += 2) {
        if (slPng.data[(rowS + x) * 4 + 3] < 225) continue;
        const bx = x + X;
        if (bx + 1 >= bgPng.width || bx < 1) continue;
        const si = rowS + x;
        const bi = rowB + bx;
        const a = slLum[si + 1] - slLum[si - 1];
        const b = bgLum[bi + 1] - bgLum[bi - 1];
        gx += a; gy += b; gxy += a * b; gxx += a * a; gyy += b * b;
        const la = slLum[si];
        const lb = bgLum[bi];
        lx += la; ly += lb; lxy += la * lb; lxx += la * la; lyy += lb * lb;
        n++;
      }
    }
    if (n < 40) continue;
    const nccOf = (sx, sy, sxy, sxx, syy) => {
      const cov = sxy - (sx * sy) / n;
      const va = sxx - (sx * sx) / n;
      const vb = syy - (sy * sy) / n;
      return cov / Math.sqrt(va * vb + 1e-9);
    };
    const grad = nccOf(gx, gy, gxy, gxx, gyy);
    const lum = nccOf(lx, ly, lxy, lxx, lyy);
    const score = grad + lum;
    if (score > best.ncc) best = { x: X, ncc: score, grad, lum };
  }
  if (best.ncc < -3) return null;
  return best;
}

/* ------------------------------------------------------------------ */
/* DOM helpers                                                         */
/* ------------------------------------------------------------------ */

const VISIBLE_FN = `
  const __vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
  };
`;

async function getPuzzleInfo(page) {
  return page.evaluate(async () => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
    };
    const toDataUrl = async (img) => {
      if (img.src.startsWith('data:')) return img.src;
      try {
        const res = await fetch(img.src, { credentials: 'include' });
        const blob = await res.blob();
        return await new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(fr.result);
          fr.onerror = () => reject(new Error('read failed'));
          fr.readAsDataURL(blob);
        });
      } catch (e) {
        return null;
      }
    };
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    };
    let root = document.querySelector('.captcha');
    let bgEl = root && root.querySelector('img.captcha_background, img[class*="background" i], img[alt*="background" i]');
    let slEl = root && root.querySelector('img.captcha_slider, img[class*="slider" i]');
    let hEl = root && root.querySelector('.captcha_handler, [class*="handler" i], [class*="handle" i]');
    if (!bgEl || !slEl || !hEl || !vis(bgEl) || !vis(slEl) || !vis(hEl)) {
      const imgs = [...document.querySelectorAll('img')].filter(vis);
      const big = imgs.find((i) => i.naturalWidth >= 200 && i.naturalHeight >= 100 && i.naturalWidth <= 1000);
      if (big) {
        const box = big.parentElement;
        const sib = box ? [...box.querySelectorAll('img')].filter(vis).filter((i) => i !== big) : [];
        const sl = sib.find((i) => i.naturalWidth < big.naturalWidth && i.naturalWidth < 220);
        if (sl) {
          const h = box.querySelector('.captcha_handler, [class*="handler" i], [class*="handle" i], [class*="btn" i]');
          if (h) { root = box; bgEl = big; slEl = sl; hEl = h; }
        }
      }
    }
    if (!bgEl || !slEl || !hEl || !vis(bgEl) || !vis(slEl) || !vis(hEl)) return null;
    const [bgSrc, slSrc] = await Promise.all([toDataUrl(bgEl), toDataUrl(slEl)]);
    return {
      bgSrc,
      slSrc,
      bgNat: [bgEl.naturalWidth, bgEl.naturalHeight],
      slNat: [slEl.naturalWidth, slEl.naturalHeight],
      bgBox: rect(bgEl),
      slBox: rect(slEl),
      handler: rect(hEl),
      className: String(root.className || ''),
    };
  }).catch(() => null);
}

async function isPuzzleVisible(page) {
  return page.evaluate(() => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
    };
    const h = document.querySelector('.captcha_handler');
    return !!(h && vis(h));
  }).catch(() => false);
}

/* ------------------------------------------------------------------ */
/* Local puzzle slider solver (e.g. 13L "Hold and slide")              */
/* ------------------------------------------------------------------ */

async function solvePuzzleSlider(page, log, attempts = 3) {
  let firstInfo = await getPuzzleInfo(page);
  if (!firstInfo) {
    // Some SPAs render the `.captcha` shell (with "Hold and slide") first and
    // load the background/slider images a second or two later — wait for them.
    const rootVisible = await page.evaluate(() => {
      const el = document.querySelector('.captcha');
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
    }).catch(() => false);
    if (!rootVisible) return { seen: false, solved: false };
    const started = Date.now();
    while (!firstInfo && Date.now() - started < 8000) {
      await sleep(350);
      firstInfo = await getPuzzleInfo(page);
    }
    if (!firstInfo) return { seen: false, solved: false };
    log('puzzle slider: images loaded');
  }
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const info = attempt === 1 ? firstInfo : await getPuzzleInfo(page);
    if (!info) return { seen: false, solved: false };
    log(`puzzle slider detected — solving locally (attempt ${attempt})`);
    const bgPng = pngFromDataUrl(info.bgSrc);
    const slPng = pngFromDataUrl(info.slSrc);
    if (!bgPng || !slPng) {
      log('slider: non-PNG images, cannot use local solver');
      return { seen: true, solved: false, reason: 'unsupported_image' };
    }
    const match = computePuzzleShift(bgPng, slPng);
    if (!match) {
      log('slider: could not compute gap');
      return { seen: true, solved: false, reason: 'no_match' };
    }
    const scale = info.bgBox.w / info.bgNat[0];
    let delta = match.x * scale;
    const maxDelta = Math.max(10, info.bgBox.w - info.handler.w * 0.2);
    delta = Math.max(4, Math.min(maxDelta, delta));
    log(`slider: gap at x=${match.x}px source (score ${match.ncc.toFixed(2)}), dragging ${delta.toFixed(1)}px`);
    const hx = info.handler.x + info.handler.w * rand(0.4, 0.6);
    const hy = info.handler.y + info.handler.h * rand(0.4, 0.6);
    await smoothDrag(page, hx, hy, delta);
    await sleep(rand(1600, 2400));
    const still = await isPuzzleVisible(page);
    if (!still) {
      log('slider: solved ✔');
      return { seen: true, solved: true, attempts: attempt, score: match.ncc };
    }
    await sleep(rand(300, 600));
  }
  log('slider: still visible after retries');
  return { seen: true, solved: false };
}

/* ------------------------------------------------------------------ */
/* Simple "slide to verify" sliders (drag handle to the end)           */
/* ------------------------------------------------------------------ */

const SIMPLE_HANDLE_SELECTORS = [
  '.slider-track .slider-handle',
  '.slider-handle',
  '.verify-move-block',
  '.slider-btn',
  '.slider-button',
  '.nc_iconfont.btn_slide',
  '#nc_1_n1z',
  '.geetest_slider_button',
  '.yidun_slider__icon',
  '.captcha-slider-btn',
  '[class*="slide-verify"] [class*="block"]',
];

async function getSimpleSlider(page) {
  return page.evaluate((selectors) => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
    };
    const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
    for (const sel of selectors) {
      for (const handle of document.querySelectorAll(sel)) {
        if (!vis(handle)) continue;
        const trackSel = '[class*="track" i], [class*="rail" i], [class*="bar" i], [class*="slider" i], [class*="verify" i]';
        let track = handle.closest(trackSel);
        if (!track || track === handle) track = handle.parentElement;
        if (!track) continue;
        const tb = track.getBoundingClientRect();
        if (tb.width < 120) {
          const parent = track.parentElement;
          if (parent && parent.getBoundingClientRect().width > tb.width) track = parent;
        }
        const hb = handle.getBoundingClientRect();
        return { handle: rect(handle), track: rect(track), className: String(track.className || '') };
      }
    }
    return null;
  }, SIMPLE_HANDLE_SELECTORS).catch(() => null);
}

async function simpleSliderState(page) {
  return page.evaluate((selectors) => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
    };
    let handleVisible = false;
    for (const sel of selectors) {
      for (const h of document.querySelectorAll(sel)) if (vis(h)) { handleVisible = true; break; }
      if (handleVisible) break;
    }
    const text = (document.body.innerText || '').toLowerCase();
    const okText = /(verified|verification (passed|successful)|success|验证通过|通过验证)/.test(text) && !/slide to verify/.test(text.replace(/verified/g, ''));
    const okEl = !!document.querySelector('[class*="verified" i], [class*="success" i][class*="slider" i], .slider-track.verified, [class*="slide-verify" i][class*="success" i]');
    return { handleVisible, okText, okEl };
  }, SIMPLE_HANDLE_SELECTORS).catch(() => ({ handleVisible: false, okText: false, okEl: false }));
}

async function solveSimpleSlider(page, log) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const info = await getSimpleSlider(page);
    if (!info) return { seen: false, solved: false };
    log(`simple slider detected — dragging to the end (attempt ${attempt})`);
    const { handle, track } = info;
    const startX = handle.x + handle.w * rand(0.4, 0.6);
    const startY = handle.y + handle.h * rand(0.4, 0.6);
    let delta = track.x + track.w - handle.x - handle.w;
    if (delta < 20) delta = track.x + track.w - (handle.x + handle.w);
    await smoothDrag(page, startX, startY, delta);
    await sleep(rand(1200, 1900));
    const state = await simpleSliderState(page);
    if (state.okEl || state.okText || !state.handleVisible) {
      log('simple slider: passed ✔');
      return { seen: true, solved: true };
    }
  }
  log('simple slider: drag did not verify');
  return { seen: true, solved: false };
}

/* ------------------------------------------------------------------ */
/* 2Captcha token solvers (optional, for reCAPTCHA / hCaptcha / Turnstile) */
/* ------------------------------------------------------------------ */

async function twoCaptchaTask(task, log, timeoutMs = 120000) {
  const key = config.twoCaptchaKey;
  const create = await fetch('https://api.2captcha.com/createTask', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientKey: key, task }),
  }).then((r) => r.json());
  if (create.errorId) throw new Error(`2Captcha createTask: ${create.errorCode || JSON.stringify(create)}`);
  const taskId = create.taskId;
  log(`2captcha task ${taskId} created (${task.type})`);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await sleep(5000);
    const res = await fetch('https://api.2captcha.com/getTaskResult', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientKey: key, taskId }),
    }).then((r) => r.json());
    if (res.errorId) throw new Error(`2Captcha getTaskResult: ${res.errorCode || JSON.stringify(res)}`);
    if (res.status === 'ready') return res.solution || {};
  }
  throw new Error('2Captcha timeout');
}

async function solveWith2Captcha(page, log) {
  if (!config.twoCaptchaKey) return { seen: false, solved: false };
  const pageUrl = page.url();
  // reCAPTCHA v2 (checkbox / invisible)
  const rc = await page.evaluate(() => {
    const el = document.querySelector('.g-recaptcha[data-sitekey], [data-sitekey][class*="g-recaptcha"]');
    if (el) return { sitekey: el.getAttribute('data-sitekey'), size: el.getAttribute('data-size') || 'normal' };
    const ifr = [...document.querySelectorAll('iframe')].find((f) => /recaptcha/i.test(f.src || '') && /[?&]k=/.test(f.src || ''));
    if (ifr) {
      const u = new URL(ifr.src);
      return { sitekey: u.searchParams.get('k'), size: u.searchParams.get('size') || 'normal' };
    }
    return null;
  }).catch(() => null);
  if (rc && rc.sitekey) {
    log('reCAPTCHA detected — asking 2Captcha for a token');
    const sol = await twoCaptchaTask({ type: 'RecaptchaV2TaskProxyless', websiteURL: pageUrl, websiteKey: rc.sitekey }, log);
    const token = sol.gRecaptchaResponse;
    if (token) {
      await page.evaluate((t) => {
        document.querySelectorAll('textarea[name="g-recaptcha-response"], #g-recaptcha-response').forEach((el) => {
          el.style.display = 'block';
          el.value = t;
          el.innerHTML = t;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        });
        try {
          const clients = window.___grecaptcha_cfg && window.___grecaptcha_cfg.clients;
          if (clients) {
            for (const key in clients) {
              const client = clients[key];
              for (const k in client) {
                const v = client[k];
                if (v && typeof v === 'object') {
                  for (const kk in v) {
                    if (typeof v[kk] === 'function' && /callback/i.test(kk)) { try { v[kk](t); } catch (e) {} }
                  }
                }
              }
            }
          }
        } catch (e) {}
      }, token);
      await sleep(rand(1500, 2500));
      log('reCAPTCHA token injected ✔');
      return { seen: true, solved: true, type: 'recaptcha' };
    }
  }
  // Turnstile
  const ts = await page.evaluate(() => {
    const el = document.querySelector('.cf-turnstile[data-sitekey], [name="cf-turnstile-response"]');
    return el ? el.getAttribute('data-sitekey') : null;
  }).catch(() => null);
  if (ts) {
    log('Turnstile detected — asking 2Captcha for a token');
    const sol = await twoCaptchaTask({ type: 'TurnstileTaskProxyless', websiteURL: pageUrl, websiteKey: ts }, log);
    const token = sol.token;
    if (token) {
      await page.evaluate((t) => {
        document.querySelectorAll('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]').forEach((el) => {
          el.value = t;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        });
      }, token);
      await sleep(rand(1500, 2500));
      return { seen: true, solved: true, type: 'turnstile' };
    }
  }
  // hCaptcha
  const hc = await page.evaluate(() => {
    const el = document.querySelector('.h-captcha[data-sitekey]');
    return el ? el.getAttribute('data-sitekey') : null;
  }).catch(() => null);
  if (hc) {
    log('hCaptcha detected — asking 2Captcha for a token');
    const sol = await twoCaptchaTask({ type: 'HCaptchaTaskProxyless', websiteURL: pageUrl, websiteKey: hc }, log);
    const token = sol.gRecaptchaResponse;
    if (token) {
      await page.evaluate((t) => {
        document.querySelectorAll('textarea[name="h-captcha-response"], textarea[name="g-recaptcha-response"]').forEach((el) => {
          el.value = t;
          el.innerHTML = t;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        });
      }, token);
      await sleep(rand(1500, 2500));
      return { seen: true, solved: true, type: 'hcaptcha' };
    }
  }
  return { seen: false, solved: false };
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Detect and attempt to solve a captcha on the page.
 * Returns { seen, solved, type }.
 */
export async function solveCaptchaIfPresent(page, log) {
  const puzzle = await solvePuzzleSlider(page, log);
  if (puzzle.seen) return { ...puzzle, type: 'puzzle_slider' };

  const simple = await solveSimpleSlider(page, log);
  if (simple.seen) return { ...simple, type: 'simple_slider' };

  try {
    const remote = await solveWith2Captcha(page, log);
    if (remote.seen) return remote;
  } catch (err) {
    log(`2captcha error: ${err.message}`);
  }
  return { seen: false, solved: false, type: null };
}

export async function hasVisibleCaptcha(page) {
  return page.evaluate(() => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0;
    };
    const sels = ['.captcha_handler', '.slider-handle', '.geetest_slider_button', '.nc_iconfont.btn_slide', '#nc_1_n1z', '.verify-move-block', '.h-captcha', '.g-recaptcha', '.cf-turnstile'];
    return sels.some((s) => [...document.querySelectorAll(s)].some(vis));
  }).catch(() => false);
}
