import { chromium } from 'playwright';
import fs from 'node:fs';
const b = await chromium.launch({ headless: true });
const ctx = await b.newContext({ viewport: { width: 1366, height: 850 }, locale: 'en-IN', timezoneId: 'Asia/Kolkata', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36' });
const p = await ctx.newPage();
p.on('response', async r => { if (/Captcha/i.test(r.url())) { try { console.log('RESP', r.url(), (await r.text()).slice(0, 600)); } catch {} } });
await p.goto('https://13l.bet/', { waitUntil: 'domcontentloaded', timeout: 45000 });
await p.waitForTimeout(3500);
await p.getByRole('button', { name: 'Register', exact: true }).first().click();
await p.waitForTimeout(1800);
const inputs = p.locator('form input');
for (const [i, v] of ['9876543210', 'Abcd1234', 'Abcd1234', '123456'].entries()) await inputs.nth(i).fill(v);
await p.getByRole('button', { name: 'Register', exact: true }).last().click();
await p.waitForTimeout(2500);
const info = await p.evaluate(() => {
  const c = document.querySelector('.captcha');
  const bg = document.querySelector('img.captcha_background');
  const sl = document.querySelector('img.captcha_slider');
  const handler = document.querySelector('.captcha_handler');
  const bar = document.querySelector('.captcha__bar');
  const r = el => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; };
  return { html: c ? c.outerHTML.slice(0, 1500) : null, bgSrc: bg?.src.slice(0, 80), bgLen: bg?.src.length, bgNat: bg ? [bg.naturalWidth, bg.naturalHeight] : null, bgBox: bg ? r(bg) : null, slSrc: sl?.src.slice(0, 80), slLen: sl?.src.length, slNat: sl ? [sl.naturalWidth, sl.naturalHeight] : null, slBox: sl ? r(sl) : null, handlerBox: handler ? r(handler) : null, barBox: bar ? r(bar) : null, bgStyle: bg ? bg.getAttribute('style') : null, handlerStyle: handler?.getAttribute('style') };
});
console.log(JSON.stringify(info, null, 1));
const imgs = await p.evaluate(() => ({ bg: document.querySelector('img.captcha_background')?.src, sl: document.querySelector('img.captcha_slider')?.src }));
for (const [k, src] of Object.entries(imgs)) {
  if (src && src.startsWith('data:image')) fs.writeFileSync(`C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/captcha-${k}.png`, Buffer.from(src.split(',')[1], 'base64'));
  console.log(k, 'saved?', !!src);
}
await p.screenshot({ path: 'C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/probe-13l-captcha.png' });
await b.close();
