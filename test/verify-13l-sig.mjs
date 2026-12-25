import crypto from 'node:crypto';
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex').toUpperCase();
const captured = { browserId: '1d591baa1c777729a463e4b8dc4c8d10', captchaId: '37b84a10-ccfd-498f-8c02-b7c1e4edea49', inviteCode: '123456', language: 'en', loginType: 'Mobile', password: 'Abcd1234', random: 826623689078, userName: '919881379666' };
console.log('computed', md5(JSON.stringify(captured)));
console.log('expected 2D2270FA22B13860E57C7ED555124F72');
function rand12() { let s = String(1 + Math.floor(Math.random() * 9)); for (let i = 0; i < 11; i++) s += String(Math.floor(Math.random() * 10)); return Number(s); }
function sign(payload) {
  const sorted = {};
  for (const k of Object.keys(payload).sort()) {
    const v = payload[k];
    if (v === null || v === undefined || v === '' || Array.isArray(v)) continue;
    sorted[k] = v;
  }
  return { random: payload.random, signature: md5(JSON.stringify(sorted)), timestamp: Math.floor(Date.now() / 1000) };
}
const body = { language: 'en' };
body.random = rand12();
Object.assign(body, sign(body));
const r = await fetch('https://13l.bet/api/Home/Captcha', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://13l.bet', referer: 'https://13l.bet/register', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36' }, body: JSON.stringify(body) });
const t = await r.text();
const j = JSON.parse(t);
console.log('captcha:', j.code, j.msg, 'keys', Object.keys(j.data || {}));
