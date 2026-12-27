import { config } from './config.js';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fast = () => Boolean(config.browserFast);

export function rand(min, max) {
  return min + Math.random() * (max - min);
}

export function randInt(min, max) {
  return Math.floor(rand(min, max + 1));
}

export function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

export function randomDigits(length) {
  let out = '';
  for (let i = 0; i < length; i++) out += String(randInt(0, 9));
  return out;
}

export function randomHex(length) {
  let out = '';
  const chars = 'abcdef0123456789';
  for (let i = 0; i < length; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

/** Generate a random 10-digit Indian mobile number (starts with 6-9). */
export function randomPhone() {
  return String(randInt(6, 9)) + randomDigits(9);
}

/** Generate a random strong-ish alphanumeric password (letters + digits, no ambiguous chars). */
export function randomPassword(length = randInt(10, 12)) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnpqrstuvwxyz';
  const digits = '23456789';
  const all = upper + lower + digits;
  const chars = [pick(upper), pick(lower), pick(digits)];
  while (chars.length < length) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/** Move the mouse along a slightly curved path to x,y then click. */
export async function humanClick(page, locator) {
  let box = null;
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
    box = await locator.boundingBox({ timeout: 2500 });
  } catch {}
  if (!box) {
    await locator.click({ timeout: 8000 });
    return;
  }
  const tx0 = box.x + box.width * rand(0.35, 0.65);
  const ty0 = box.y + box.height * rand(0.35, 0.65);
  const vp = page.viewportSize() || { width: 1366, height: 768 };
  const sx = Math.max(0, Math.min(vp.width, tx0 + rand(-160, 160)));
  const sy = Math.max(0, Math.min(vp.height, ty0 + rand(-110, 110)));
  await page.mouse.move(sx, sy);
  await page.mouse.move(tx0, ty0, { steps: fast() ? randInt(4, 8) : randInt(8, 16) });
  await sleep(fast() ? rand(30, 80) : rand(70, 190));
  // Re-read the element position right before pressing: lazy content often shifts
  // the layout after load and the old coordinates would miss the button/field.
  let tx = tx0; let ty = ty0;
  const box2 = await locator.boundingBox({ timeout: 1200 }).catch(() => null);
  if (box2) {
    const nx = box2.x + box2.width * rand(0.35, 0.65);
    const ny = box2.y + box2.height * rand(0.35, 0.65);
    if (Math.abs(nx - tx) > 1.5 || Math.abs(ny - ty) > 1.5) {
      tx = nx; ty = ny;
      await page.mouse.move(tx, ty, { steps: fast() ? 3 : 6 });
      await sleep(fast() ? rand(25, 60) : rand(50, 120));
    }
  }
  await page.mouse.down();
  await sleep(fast() ? rand(20, 50) : rand(40, 110));
  await page.mouse.up();
}

/** Type text with human-like per-key delays. Falls back to fill() if typing did not register. */
export async function humanType(locator, text, { clear = true } = {}) {
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
    await locator.click({ timeout: 5000 });
    await sleep(fast() ? rand(30, 80) : rand(80, 200));
    if (clear) {
      await locator.press('Control+A').catch(() => {});
      await locator.press('Backspace').catch(() => {});
    }
    await locator.pressSequentially(String(text), { delay: fast() ? randInt(12, 35) : randInt(45, 115) });
    await sleep(fast() ? rand(40, 100) : rand(100, 220));
    const val = await locator.inputValue().catch(() => '');
    if (val !== String(text)) {
      await locator.fill(String(text));
      await sleep(fast() ? rand(30, 70) : rand(60, 140));
    }
  } catch (err) {
    await locator.fill(String(text)).catch(() => {});
  }
}

/**
 * Smooth human-like drag from (startX, startY) by deltaX pixels.
 * Uses ease-out acceleration, small vertical wobble and an optional micro-overshoot.
 */
export async function smoothDrag(page, startX, startY, deltaX) {
  const steps = Math.max(18, Math.min(46, Math.round(Math.abs(deltaX) / 5)));
  await page.mouse.move(startX, startY);
  await sleep(rand(120, 260));
  await page.mouse.down();
  await sleep(rand(90, 170));
  const wobbleAmp = rand(0.8, 2.2);
  const wobbleFreq = rand(7, 12);
  const overshoot = rand(2, 5);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const eased = 1 - Math.pow(1 - t, 2.1);
    const over = t > 0.86 && t < 1 ? overshoot * Math.sin(((t - 0.86) / 0.14) * Math.PI) : 0;
    const x = startX + deltaX * eased + over;
    const y = startY + Math.sin(t * wobbleFreq) * wobbleAmp;
    await page.mouse.move(x, y, { steps: 2 });
    await sleep(rand(10, 26));
  }
  await page.mouse.move(startX + deltaX, startY, { steps: 3 });
  await sleep(rand(120, 260));
  await page.mouse.up();
}
