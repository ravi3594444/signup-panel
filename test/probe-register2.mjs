import { chromium } from 'playwright';
const b = await chromium.launch({ headless: true });
const ctx = await b.newContext({ viewport: { width: 1366, height: 850 }, locale: 'en-IN', timezoneId: 'Asia/Kolkata', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36' });
const p = await ctx.newPage();
const reqs = [];
p.on('request', r => { if (/api|register|signup|captcha|verify|sms|code/i.test(r.url()) && ['xhr', 'fetch', 'document'].includes(r.resourceType())) reqs.push(r.method() + ' ' + r.url().slice(0, 140)); });
await p.goto('https://13l.bet/', { waitUntil: 'domcontentloaded', timeout: 45000 });
await p.waitForTimeout(4000);
await p.getByRole('button', { name: 'Register', exact: true }).first().click();
await p.waitForTimeout(2000);
const inputs = p.locator('form input');
const n = await inputs.count();
console.log('inputs in form', n);
const vals = ['9876543210', 'Abcd1234', 'Abcd1234', '123456'];
for (let i = 0; i < n; i++) { await inputs.nth(i).fill(vals[i] || '123456'); }
await p.waitForTimeout(300);
// check any agreement checkbox
const checks = await p.locator('input[type=checkbox]').count();
console.log('checkboxes', checks);
await p.getByRole('button', { name: 'Register', exact: true }).last().click();
await p.waitForTimeout(4000);
console.log('url now', p.url());
console.log('requests', reqs.slice(-12));
const info = await p.evaluate(() => {
  const vis = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const txt = el => (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  return {
    inputs: [...document.querySelectorAll('input')].filter(vis).map(e => `${e.type}:${e.placeholder}:${e.value}`),
    buttons: [...document.querySelectorAll('button,[role=button],[class*=btn]')].filter(vis).map(txt).filter(Boolean).slice(0, 30),
    sliders: [...document.querySelectorAll('[class*=slider],[class*=slide],[class*=captcha],[class*=verify],[id*=captcha],[id*=nc_]')].filter(vis).map(e => `${e.tagName}.${String(e.className).slice(0, 60)} id=${e.id} text=${txt(e).slice(0, 30)}`).slice(0, 20),
    iframes: [...document.querySelectorAll('iframe')].filter(vis).map(f => (f.src || '').slice(0, 110)),
    body: document.body.innerText.replace(/\s+/g, ' ').trim().slice(0, 500),
  };
});
console.log(JSON.stringify(info, null, 1));
await p.screenshot({ path: 'C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/probe-13l-after-submit.png' });
await b.close();
