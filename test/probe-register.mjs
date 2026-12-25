import { chromium } from 'playwright';
const b = await chromium.launch({ headless: true });
const ctx = await b.newContext({ viewport: { width: 1366, height: 850 }, locale: 'en-IN', timezoneId: 'Asia/Kolkata', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36' });
const p = await ctx.newPage();
await p.goto('https://13l.bet/', { waitUntil: 'domcontentloaded', timeout: 45000 });
await p.waitForTimeout(4500);
await p.getByRole('button', { name: 'Register', exact: true }).first().click();
await p.waitForTimeout(2500);
const info = await p.evaluate(() => {
  const vis = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const txt = el => (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 50);
  return {
    url: location.href,
    inputs: [...document.querySelectorAll('input')].filter(vis).map(e => ({ type: e.type, name: e.name, id: e.id, ph: e.placeholder, acomp: e.autocomplete, cls: String(e.className).slice(0, 80) })),
    buttons: [...document.querySelectorAll('button,[role=button]')].filter(vis).map(txt).filter(Boolean).slice(0, 25),
    forms: [...document.querySelectorAll('form')].filter(vis).length,
    text: [...document.querySelectorAll('div,form')].filter(el => vis(el) && el.innerText && el.innerText.length < 700 && /register|invite|password|phone|mobile/i.test(el.innerText)).slice(-6).map(el => el.innerText.replace(/\s+/g, ' ').trim().slice(0, 350)),
    iframes: [...document.querySelectorAll('iframe')].filter(vis).map(f => f.src.slice(0, 120)),
  };
});
console.log(JSON.stringify(info, null, 1));
await p.screenshot({ path: 'C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/probe-13l-register.png' });
await b.close();
