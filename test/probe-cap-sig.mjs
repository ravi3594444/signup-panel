function sig() { let s = ''; for (let i = 0; i < 32; i++) s += '0123456789ABCDEF'[Math.floor(Math.random() * 16)]; return s; }
const variants = [
  { language: 'en', random: Math.floor(Math.random() * 9e11 + 1e11), signature: sig(), timestamp: Math.floor(Date.now() / 1000) },
  { language: 'en', random: 123, signature: 'abc', timestamp: 1 },
];
for (const body of variants) {
  const r = await fetch('https://13l.bet/api/Home/Captcha', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://13l.bet', referer: 'https://13l.bet/register', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36' }, body: JSON.stringify(body) });
  const t = await r.text();
  console.log(JSON.stringify(body), '=>', t.slice(0, 120), '...', t.slice(-120));
}
