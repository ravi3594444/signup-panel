const body = { language: 'en', random: 148305006325, signature: '19365B78BC36277C78DE7FDE1991CD4E', timestamp: 1798205280 };
const r = await fetch('https://13l.bet/api/Home/Captcha', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://13l.bet', referer: 'https://13l.bet/register', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36' }, body: JSON.stringify(body) });
const t = await r.text();
console.log('status', r.status, 'len', t.length);
try {
  const j = JSON.parse(t);
  const d = j.data || {};
  for (const [k, v] of Object.entries(d)) {
    if (typeof v === 'string' && v.length > 100) console.log(k, '=> string len', v.length, v.slice(0, 60));
    else console.log(k, '=>', JSON.stringify(v));
  }
} catch { console.log(t.slice(0, 400)); }
