import fs from 'node:fs';
const t = fs.readFileSync('C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/13l/useStyle-B13CD9yr.js', 'utf8');
console.log('HEAD:', t.slice(0, 900));
for (const key of ['MD5', 'md5', 'sha1', 'sha256', 'Uint8Array', 'function C(', 'C=', 'var C', 'JSON.stringify(a)']) {
  const i = t.indexOf(key);
  if (i >= 0) console.log(`\n== ${key} @ ${i}: …` + t.slice(Math.max(0, i - 260), i + 360).replace(/\s+/g, ' ') + '…');
}
