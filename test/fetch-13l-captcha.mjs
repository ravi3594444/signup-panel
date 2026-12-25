import fs from 'node:fs';
const out = 'C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/';
const r = await fetch('https://13l.bet/js/captcha-R1emZbNG.js');
const text = await r.text();
fs.writeFileSync(out + 'captcha-R1emZbNG.js', text);
console.log('len', text.length);
const idx = [...text.matchAll(/track/g)].map((m) => m.index);
console.log('track occurrences', idx.length);
for (const i of idx.slice(0, 12)) console.log('...', text.slice(Math.max(0, i - 200), i + 260).replace(/\s+/g, ' '));
