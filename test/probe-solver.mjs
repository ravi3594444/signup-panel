import crypto from 'node:crypto';
import fs from 'node:fs';
import { PNG } from 'pngjs';
import { computePuzzleShift } from '../lib/captcha.js';

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex').toUpperCase();
function signPayload(payload) {
  const body = { ...payload };
  let r = String(1 + Math.floor(Math.random() * 9)); for (let i = 0; i < 11; i++) r += String(Math.floor(Math.random() * 10));
  body.random = Number(r);
  const signed = {};
  for (const k of Object.keys(body).sort()) { const v = body[k]; if (['signature', 'track', 'timestamp'].includes(k) || v === '' || v === null || Array.isArray(v)) continue; signed[k] = v; }
  body.signature = md5(JSON.stringify(signed));
  body.timestamp = Math.floor(Date.now() / 1000);
  return body;
}
const lum = (p, i) => 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];

function metrics(bg, sl) {
  const W = sl.width, H = sl.height; let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (sl.data[(y * W + x) * 4 + 3] > 200) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const out = { grad: [], lum: [] };
  for (let X = 0; X <= bg.width - W; X++) {
    let ng = 0, gx = 0, gy = 0, gxy = 0, gxx = 0, gyy = 0, nl = 0, lx = 0, ly = 0, lxy = 0, lxx = 0, lyy = 0;
    for (let y = Math.max(minY, 1); y <= Math.min(maxY, H - 2); y += 2) for (let x = Math.max(minX, 4); x <= Math.min(maxX, W - 5); x += 2) {
      const si = (y * W + x) * 4; if (sl.data[si + 3] < 225) continue;
      const bx = x + X; if (bx + 4 >= bg.width) continue;
      const bi = (y * bg.width + bx) * 4;
      const a = lum(sl.data, si + 4) - lum(sl.data, si - 4), b = lum(bg.data, bi + 4) - lum(bg.data, bi - 4);
      ng++; gx += a; gy += b; gxy += a * b; gxx += a * a; gyy += b * b;
      const la = lum(sl.data, si), lb = lum(bg.data, bi);
      nl++; lx += la; ly += lb; lxy += la * lb; lxx += la * la; lyy += lb * lb;
    }
    const ncc = (n, sx, sy, sxy, sxx, syy) => { const cov = sxy - sx * sy / n, va = sxx - sx * sx / n, vb = syy - sy * sy / n; return cov / Math.sqrt(va * vb + 1e-9); };
    out.grad.push({ X, s: ng > 40 ? ncc(ng, gx, gy, gxy, gxx, gyy) : -2 });
    out.lum.push({ X, s: nl > 40 ? ncc(nl, lx, ly, lxy, lxx, lyy) : -2 });
  }
  const top = (arr) => [...arr].sort((a, b) => b.s - a.s).slice(0, 4).map((r) => `${r.X}:${r.s.toFixed(2)}`).join(' ');
  const comb = out.grad.map((g, i) => ({ X: g.X, s: g.s + out.lum[i].s })).sort((a, b) => b.s - a.s).slice(0, 4).map((r) => `${r.X}:${r.s.toFixed(2)}`).join(' ');
  return { grad: top(out.grad), lum: top(out.lum), comb, bbox: [minX, maxX, minY, maxY] };
}

const dir = 'C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/solver/';
fs.mkdirSync(dir, { recursive: true });
for (let i = 0; i < 4; i++) {
  const body = signPayload({ language: 'en' });
  const r = await fetch('https://13l.bet/api/Home/Captcha', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://13l.bet', referer: 'https://13l.bet/register', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (j.code !== 0) { console.log('captcha error', j); continue; }
  const bg = PNG.sync.read(Buffer.from(j.data.backgroundImage.split(',')[1], 'base64'));
  const sl = PNG.sync.read(Buffer.from(j.data.sliderImage.split(',')[1], 'base64'));
  fs.writeFileSync(`${dir}bg-${i}.png`, PNG.sync.write(bg));
  fs.writeFileSync(`${dir}sl-${i}.png`, PNG.sync.write(sl));
  const m = metrics(bg, sl);
  const best = computePuzzleShift(bg, sl);
  console.log(`#${i} bg ${bg.width}x${bg.height} sl ${sl.width}x${sl.height} bbox ${m.bbox} | current=${best.x}:${best.ncc.toFixed(2)}`);
  console.log('   grad:', m.grad);
  console.log('   lum :', m.lum);
  console.log('   sum :', m.comb);
}
