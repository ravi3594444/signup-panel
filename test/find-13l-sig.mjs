import { chromium } from 'playwright';
import fs from 'node:fs';
const b = await chromium.launch({ headless: true });
const ctx = await b.newContext({ viewport: { width: 1366, height: 850 }, locale: 'en-IN', timezoneId: 'Asia/Kolkata', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36' });
const p = await ctx.newPage();
const urls = [];
p.on('response', r => { const u = r.url(); if (/\.js(\?|$)/.test(u)) urls.push(u); });
await p.goto('https://13l.bet/register', { waitUntil: 'domcontentloaded', timeout: 45000 });
await p.waitForTimeout(5000);
const uniq = [...new Set(urls)];
console.log('scripts', uniq.length);
const dir = 'C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/13l/';
fs.mkdirSync(dir, { recursive: true });
let n = 0;
for (const u of uniq) {
  try {
    const r = await ctx.request.get(u, { timeout: 20000 });
    if (!r.ok()) continue;
    const t = await r.text();
    const name = u.split('/').pop().split('?')[0];
    if (/signature|Captcha/i.test(t)) {
      n++;
      fs.writeFileSync(dir + name, t);
      const idx = [...t.matchAll(/signature/gi)].map(m => m.index);
      console.log('==', name, 'len', t.length, 'sig hits', idx.length);
      for (const i of idx.slice(0, 4)) console.log('   …' + t.slice(Math.max(0, i - 300), i + 300).replace(/\s+/g, ' ') + '…');
    }
  } catch (e) { console.log('ERR', u, e.message.slice(0, 80)); }
}
console.log('saved', n);
await b.close();
