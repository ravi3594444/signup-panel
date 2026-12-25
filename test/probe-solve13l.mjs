import { chromium } from 'playwright';
import { PNG } from 'pngjs';
const b = await chromium.launch({ headless: true });
const ctx = await b.newContext({ viewport: { width: 1366, height: 850 }, locale: 'en-IN', timezoneId: 'Asia/Kolkata', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36' });
const p = await ctx.newPage();
p.on('request', r => { if (/Captcha|Register/i.test(r.url()) && /api/i.test(r.url())) console.log('REQ', r.method(), r.url().slice(-60), (r.postData() || '').slice(0, 200)); });
p.on('response', async r => { if (/api\/Home\/(Captcha|Register)/i.test(r.url())) { try { const t = await r.text(); console.log('RESP', r.url().slice(-45), t.length > 300 ? t.slice(0, 160) + '...' + t.slice(-120) : t); } catch {} } });
await p.goto('https://13l.bet/', { waitUntil: 'domcontentloaded', timeout: 45000 });
await p.waitForTimeout(3500);
await p.getByRole('button', { name: 'Register', exact: true }).first().click();
await p.waitForTimeout(1800);
const inputs = p.locator('form input');
for (const [i, v] of ['9876543210', 'Abcd1234', 'Abcd1234', '123456'].entries()) await inputs.nth(i).fill(v);
await p.getByRole('button', { name: 'Register', exact: true }).last().click();
await p.waitForSelector('.captcha_handler', { timeout: 8000 });
await p.waitForTimeout(600);
const info = await p.evaluate(() => {
  const bgEl = document.querySelector('img.captcha_background'), slEl = document.querySelector('img.captcha_slider'), hEl = document.querySelector('.captcha_handler');
  const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
  return { bg: { src: bgEl.src, w: bgEl.naturalWidth, h: bgEl.naturalHeight, box: rect(bgEl) }, sl: { src: slEl.src, w: slEl.naturalWidth, h: slEl.naturalHeight, box: rect(slEl) }, handler: rect(hEl) };
});
const decode = src => PNG.sync.read(Buffer.from(src.split(',')[1], 'base64'));
const bg = decode(info.bg.src), sl = decode(info.sl.src);
const lum = (p, i) => 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];
let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1;
for (let y = 0; y < sl.height; y++) for (let x = 0; x < sl.width; x++) if (sl.data[(y * sl.width + x) * 4 + 3] > 200) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
let best = { X: 0, ncc: -2 };
for (let X = 0; X <= bg.width - sl.width; X++) {
  let n = 0, sxy = 0, sx = 0, sy = 0, sxx = 0, syy = 0;
  for (let y = minY; y <= maxY; y += 2) for (let x = Math.max(minX, 1); x <= maxX; x += 2) {
    const si = (y * sl.width + x) * 4; if (sl.data[si + 3] < 230) continue;
    const bx = x + X; if (bx + 1 >= bg.width) continue;
    const bi = (y * bg.width + bx) * 4;
    const a = lum(sl.data, si + 4) - lum(sl.data, si - 4), bb = lum(bg.data, bi + 4) - lum(bg.data, bi - 4);
    n++; sx += a; sy += bb; sxy += a * bb; sxx += a * a; syy += bb * bb;
  }
  const cov = sxy - sx * sy / n, va = sxx - sx * sx / n, vb = syy - sy * sy / n;
  const ncc = cov / Math.sqrt(va * vb + 1e-9);
  if (ncc > best.ncc) best = { X, ncc };
}
const scale = info.bg.box.width / info.bg.w;
const delta = best.X * scale;
console.log('best', best, 'scale', scale.toFixed(4), 'delta px', delta.toFixed(2), 'slider piece bbox', minX, maxX, minY, maxY);
// human drag
const h = info.handler;
const startX = h.x + h.width / 2, startY = h.y + h.height / 2;
await p.mouse.move(startX, startY);
await p.mouse.down();
const steps = 28;
for (let i = 1; i <= steps; i++) {
  const t = i / steps; const eased = 1 - Math.pow(1 - t, 2.2);
  const over = i === steps ? 0 : (i > steps * 0.85 ? 2 : 0);
  await p.mouse.move(startX + delta * eased + over, startY + Math.sin(t * 9) * 1.5, { steps: 2 });
  await p.waitForTimeout(12 + Math.random() * 18);
}
await p.waitForTimeout(120);
await p.mouse.up();
await p.waitForTimeout(3500);
const after = await p.evaluate(() => {
  const vis = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  return { url: location.href, captcha: !!document.querySelector('.captcha') && vis(document.querySelector('.captcha')), text: document.body.innerText.replace(/\s+/g, ' ').trim().slice(0, 500), toasts: [...document.querySelectorAll('[class*=toast],[class*=message],[class*=error],[class*=tip]')].filter(vis).map(e => e.innerText.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 8), handlerStyle: document.querySelector('.captcha_handler')?.getAttribute('style'), progressText: document.querySelector('.captcha_progress_bar__text')?.innerText };
});
console.log('AFTER', JSON.stringify(after, null, 1));
await p.screenshot({ path: 'C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/probe-13l-solved.png' });
await b.close();
