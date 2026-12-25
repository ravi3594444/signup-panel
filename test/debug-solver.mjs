import fs from 'node:fs';
import { PNG } from 'pngjs';
import { computePuzzleShift } from '../lib/captcha.js';
const dir = 'C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/solver/';
const bg = PNG.sync.read(fs.readFileSync(dir + 'bg-0.png'));
const sl = PNG.sync.read(fs.readFileSync(dir + 'sl-0.png'));
const r = computePuzzleShift(bg, sl);
console.log('computePuzzleShift:', r);
const lum = (p, i) => 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];
for (const stride of [1, 2]) {
  let best = { X: 0, s: -2 };
  for (let X = 0; X <= bg.width - sl.width; X++) {
    let n = 0, sx = 0, sy = 0, sxy = 0, sxx = 0, syy = 0;
    for (let y = 1; y < sl.height - 1; y += stride) for (let x = 4; x < sl.width - 4; x += stride) {
      const si = (y * sl.width + x) * 4; if (sl.data[si + 3] < 225) continue;
      const bx = x + X; if (bx + 4 >= bg.width) continue;
      const bi = (y * bg.width + bx) * 4;
      const a = lum(sl.data, si + 4) - lum(sl.data, si - 4), b = lum(bg.data, bi + 4) - lum(bg.data, bi - 4);
      n++; sx += a; sy += b; sxy += a * b; sxx += a * a; syy += b * b;
    }
    const cov = sxy - sx * sy / n, va = sxx - sx * sx / n, vb = syy - sy * sy / n;
    const s = cov / Math.sqrt(va * vb + 1e-9);
    if (s > best.s) best = { X, s };
  }
  console.log('stride', stride, 'best', best);
}
