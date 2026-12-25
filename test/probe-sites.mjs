import { chromium } from 'playwright';
const b = await chromium.launch({ headless: true });
for (const url of ['https://13l.bet/', 'https://www.92game1.com/']) {
  const ctx = await b.newContext({ viewport: { width: 1366, height: 850 }, locale: 'en-IN', timezoneId: 'Asia/Kolkata', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36' });
  const p = await ctx.newPage();
  try {
    const t0 = Date.now();
    await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await p.waitForTimeout(5000);
    console.log('===', url, '->', p.url(), 'title:', await p.title(), 'load ms', Date.now() - t0);
    const info = await p.evaluate(() => {
      const vis = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const txt = el => (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 40);
      const clicky = [...document.querySelectorAll('a,button,[role=button],input[type=button],input[type=submit]')].filter(vis).map(e => `${e.tagName.toLowerCase()}:${txt(e)}`).filter(s => s.length > 2).slice(0, 40);
      const inputs = [...document.querySelectorAll('input')].filter(vis).map(e => `${e.type || 'text'}:${e.name || e.id || e.placeholder || ''}`).slice(0, 20);
      return { clicky, inputs, bodySnippet: document.body.innerText.replace(/\s+/g, ' ').trim().slice(0, 600) };
    });
    console.log(JSON.stringify(info, null, 1));
    await p.screenshot({ path: `C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/probe-${url.includes('13l') ? '13l' : '92g'}.png` });
  } catch (e) { console.log('ERR', url, e.message.slice(0, 200)); }
  await ctx.close();
}
await b.close();
