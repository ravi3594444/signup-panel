import fs from 'node:fs';
import { PNG } from 'pngjs';
const dir = 'C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/';
const bg = PNG.sync.read(fs.readFileSync(dir + 'captcha-bg.png'));
const sl = PNG.sync.read(fs.readFileSync(dir + 'captcha-sl.png'));
const lum = (p, i) => 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];
// piece opaque bbox (alpha > 200)
let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1, cnt = 0;
for (let y = 0; y < sl.height; y++) for (let x = 0; x < sl.width; x++) {
  const a = sl.data[(y * sl.width + x) * 4 + 3];
  if (a > 200) { cnt++; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
}
console.log('piece opaque bbox', minX, maxX, minY, maxY, 'count', cnt);
// luminance stats of bg; find dark region threshold
const hist = new Array(26).fill(0);
for (let y = 0; y < bg.height; y++) for (let x = 0; x < bg.width; x++) { const l = lum(bg.data, (y * bg.width + x) * 4); hist[Math.floor(l / 10)]++; }
console.log('bg lum hist', hist.join(','));
// try NCC on luminance + on gradients
function score(X, mode) {
  let n = 0, sxy = 0, sx = 0, sy = 0, sxx = 0, syy = 0;
  for (let y = minY; y <= maxY; y += 2) for (let x = minX; x <= maxX; x += 2) {
    const si = (y * sl.width + x) * 4;
    if (sl.data[si + 3] < 230) continue;
    const bx = x + X; if (bx < 0 || bx + 1 >= bg.width || y + 1 >= bg.height) continue;
    let a, b;
    if (mode === 'lum') { a = lum(sl.data, si); b = lum(bg.data, (y * bg.width + bx) * 4); }
    else {
      const bi = (y * bg.width + bx) * 4;
      a = lum(sl.data, si + 4) - lum(sl.data, si - 4);
      b = lum(bg.data, bi + 4) - lum(bg.data, bi - 4);
    }
    n++; sx += a; sy += b; sxy += a * b; sxx += a * a; syy += b * b;
  }
  const cov = sxy - sx * sy / n, va = sxx - sx * sx / n, vb = syy - sy * sy / n;
  return { ncc: cov / Math.sqrt(va * vb + 1e-9), meanA: sx / n, meanB: sy / n };
}
for (const mode of ['lum', 'grad']) {
  const res = [];
  for (let X = 0; X <= bg.width - sl.width; X += 1) res.push({ X, ...score(X, mode) });
  res.sort((a, b) => b.ncc - a.ncc);
  console.log(mode, 'top:', res.slice(0, 8).map(r => `X=${r.X} ncc=${r.ncc.toFixed(3)} mA=${r.meanA.toFixed(0)} mB=${r.meanB.toFixed(0)}`).join(' | '));
}
// Save a visualization of bg scaled? We'll print luminance in hole candidate zone grid (coarse)
let out = '';
const step = 16;
for (let y = 0; y < bg.height; y += step) {
  let row = '';
  for (let x = 0; x < bg.width; x += step) {
    const l = lum(bg.data, (y * bg.width + x) * 4);
    row += l < 40 ? '#' : l < 70 ? 'x' : l < 110 ? '+' : l < 160 ? '.' : ' ';
  }
  out += row + '\n';
}
console.log(out);
