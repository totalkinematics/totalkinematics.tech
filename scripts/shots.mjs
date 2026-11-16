// Screenshots of every section from a running server: node scripts/shots.mjs [url] [outDir]
// Uses Playwright's Chromium with SwiftShader so WebGL renders headless.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const url = process.argv[2] ?? 'http://localhost:4321/';
const out = process.argv[3] ?? 'shots';
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});

async function run(name, viewport, targets) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => document.documentElement.classList.contains('stage-ready'), null, { timeout: 120000 });
  await page.waitForTimeout(3500);
  for (const [label, selector, offset = 0, wait = 2600] of targets) {
    await page.evaluate(
      ([sel, off]) => {
        const el = sel ? document.querySelector(sel) : null;
        const y = el ? el.getBoundingClientRect().top + window.scrollY + off * window.innerHeight : off;
        window.scrollTo(0, y);
      },
      [selector, offset],
    );
    await page.waitForTimeout(wait);
    await page.screenshot({ path: `${out}/${name}-${label}.png`, timeout: 120000 });
    console.log(`${name}-${label}`);
  }
  if (errors.length) console.log(`${name} errors:\n  ${errors.join('\n  ')}`);
  await page.close();
}

const desktop = [
  ['01-hero', null, 0],
  ['03-tk1', '#tk1', 0],
  ['04-legs', '[data-chapter="legs"]', 0.3],
  ['05-arms', '[data-chapter="arms"]', 0.3],
  ['06-head', '[data-chapter="head"]', 0.3],
  ['07-torso', '[data-chapter="torso"]', 0.3],
  ['08-joints', '[data-chapter="joints"]', 0.3],
  ['09-intel', '#intelligence', 0.1, 9000],
  ['12-parts', '#parts', 0],
  ['13-parts-mid', '#parts', 1.5],
  ['14-bench', '#kinebench', 0.3, 7500],
  ['15-research', '#research', 0],
  ['16-close', '[data-close]', 0.2],
  ['17-footer', 'footer.foot', -0.5],
];

const only = process.env.ONLY;
await run('desktop', { width: 1440, height: 900 }, only ? desktop.filter(([l]) => l.includes(only)) : desktop);
if (!only) {
  await run('mobile', { width: 390, height: 844 }, [
    ['01-hero', null, 0],
    ['03-tk1', '#tk1', 0],
    ['04-legs', '[data-chapter="legs"]', 0.4],
    ['09-intel', '#intelligence', 0.1, 6000],
    ['17-footer', 'footer.foot', -0.5],
  ]);
}
await browser.close();
