import fs from 'node:fs';
const t = fs.readFileSync('C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/captcha-R1emZbNG.js', 'utf8');
for (const key of ['startTime', 'tracks', 'backgroundImage', 'sliderImage', 'captcha_slider', 'captcha_background', 'Captcha']) {
  const idx = [...t.matchAll(new RegExp(key, 'g'))].map((m) => m.index);
  console.log(`\n===== ${key} (${idx.length}) =====`);
  for (const i of idx.slice(0, 4)) console.log('…' + t.slice(Math.max(0, i - 220), i + 320).replace(/\s+/g, ' ') + '…');
}
