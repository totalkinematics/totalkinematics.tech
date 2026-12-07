// The link preview image, from the hero of a running server: node scripts/og.mjs [url]
// Writes public/og.png at 1200 x 630.
import { chromium } from 'playwright';

const url = process.argv[2] ?? 'http://localhost:4321/';
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.addInitScript(() =>
    document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP blocked ${e.blockedURI} (${e.effectiveDirective})`)),
  );
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => document.documentElement.classList.contains('stage-ready'), null, { timeout: 120000 });
  await page.addStyleTag({ content: '[data-nav], .loader, .scroll { visibility: hidden !important; }' });
  await page.waitForTimeout(16000);
  if (errors.length) {
    console.error(`og errors:\n  ${errors.join('\n  ')}`);
    process.exitCode = 1;
  } else {
    await page.screenshot({ path: 'public/og.png' });
    console.log('public/og.png');
  }
} finally {
  await browser.close();
}
