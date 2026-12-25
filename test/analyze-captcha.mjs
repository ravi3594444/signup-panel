import fs from 'node:fs';
import { PNG } from 'pngjs';
for (const name of ['bg', 'sl']) {
  const png = PNG.sync.read(fs.readFileSync(`C:/Users/Roman/AppData/Local/Temp/opencode/zenvix/captcha-${name}.png`));
  let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1, transparent = 0, semi = 0;
  for (let y = 0; y < png.height; y++) for (let x = 0; x < png.width; x++) {
    const a = png.data[(y * png.width + x) * 4 + 3];
    if (a === 0) { transparent++; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
    else if (a < 255) semi++;
  }
  console.log(name, png.width, 'x', png.height, 'transparent', transparent, 'semi', semi, 'bbox', minX, maxX, minY, maxY);
}
