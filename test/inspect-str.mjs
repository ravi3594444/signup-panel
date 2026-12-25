import fs from 'node:fs';
const dir = 'C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/13l/';
const t = fs.readFileSync(dir + 'register-CVkvGm_W.js', 'utf8');
console.log('REGISTER CHUNK:\n', t.slice(0, 3000));
const r = await fetch('https://13l.bet/js/string-BX-eq5FZ.js');
const st = await r.text();
fs.writeFileSync(dir + 'string-BX-eq5FZ.js', st);
console.log('\nSTRING FILE len', st.length);
console.log(st.slice(0, 2500));
