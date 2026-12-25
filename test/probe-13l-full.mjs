import { chromium } from 'playwright';
import { PNG } from 'pngjs';
const phone = '9' + String(Math.floor(Math.random() * 900000000 + 100000000));
const b = await chromium.launch({ headless: true });
const ctx = await b.newContext({ viewport: { width: 1366, height: 850 }, locale: 'en-IN', timezoneId: 'Asia/Kolkata', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36' });
const p = await ctx.newPage();
let lastRegisterReq = null;
p.on('request', r => { if (/api\/Home\/Register/i.test(r.url())) lastRegisterReq = r.postData(); });
p.on('response', async r => { if (/api\/Home\/(Register|Captcha)/i.test(r.url())) { try { const t = await r.text(); console.log('RESP', r.url().slice(-30), t.length > 420 ? t.slice(0, 200) + ' ... ' + t.slice(-160) : t); } catch {} } });
await p.goto('https://13l.bet/', { waitUntil: 'domcontentloaded', timeout: 45000 });
await p.waitForTimeout(3500);
await p.getByRole('button', { name: 'Register', exact: true }).first().click();
await p.waitForTimeout(1800);
const inputs = p.locator('form input');
for (const [i, v] of [phone, 'Abcd1234', 'Abcd1234', '123456'].entries()) await inputs.nth(i).fill(v);
await p.getByRole('button', { name: 'Register', exact: true }).last().click();
await p.waitForSelector('.captcha_handler', { timeout: 8000 });
await p.waitForTimeout(700);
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
console.log('phone', phone, 'best', best, 'delta px', delta.toFixed(2));
const h = info.handler;
const startX = h.x + h.width / 2, startY = h.y + h.height / 2;
await p.mouse.move(startX, startY);
await p.mouse.down();
for (let i = 1; i <= 28; i++) {
  const t = i / 28; const eased = 1 - Math.pow(1 - t, 2.2);
  await p.mouse.move(startX + delta * eased, startY + Math.sin(t * 9) * 1.5, { steps: 2 });
  await p.waitForTimeout(12 + Math.random() * 18);
}
await p.waitForTimeout(120);
await p.mouse.up();
await p.waitForTimeout(3800);
console.log('FULL REGISTER PAYLOAD:', lastRegisterReq);
console.log('AFTER:', JSON.stringify(await p.evaluate(() => ({ url: location.href, text: document.body.innerText.replace(/\s+/g, ' ').trim().slice(0, 300) }))));
await b.close();
