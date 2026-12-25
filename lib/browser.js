import { chromium } from 'playwright';
import { config } from './config.js';

let browser = null;
let launching = null;

export async function getBrowser() {
  if (browser && browser.isConnected()) return browser;
  if (launching) return launching;
  launching = (async () => {
    const args = [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--lang=en-IN',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ];
    try {
      browser = await chromium.launch({ headless: config.headless, channel: 'chromium', args });
    } catch (err) {
      console.error('[browser] channel chromium failed, falling back to default:', err.message);
      browser = await chromium.launch({ headless: config.headless, args });
    }
    browser.on('disconnected', () => { browser = null; });
    console.log(`[browser] launched Chromium (headless=${config.headless})`);
    return browser;
  })();
  try {
    return await launching;
  } finally {
    launching = null;
  }
}

export async function closeBrowser() {
  try { if (browser) await browser.close(); } catch {}
  browser = null;
}
