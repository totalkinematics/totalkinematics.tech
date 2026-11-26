// The link preview image, from the hero of a running server: node scripts/og.mjs [url]
// Writes public/og.png at 1200 x 630.
import { chromium } from 'playwright';

const url = process.argv[2] ?? 'http://localhost:4321/';
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
await page.goto(url, { waitUntil: 'load' });
await page.waitForFunction(() => document.documentElement.classList.contains('stage-ready'), null, { timeout: 120000 });
await page.addStyleTag({ content: '[data-nav], .loader, .scroll { visibility: hidden !important; }' });
await page.waitForTimeout(16000);
await page.screenshot({ path: 'public/og.png' });
await browser.close();
console.log('public/og.png');
