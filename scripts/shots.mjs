// Screenshots of every section from a running server: node scripts/shots.mjs [url] [outDir]
// Uses Playwright's Chromium with SwiftShader so WebGL renders headless.
// REDUCED=1 asks for reduced motion: every model holds still, so two runs can be compared pixel for pixel.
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
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1, reducedMotion: process.env.REDUCED ? 'reduce' : 'no-preference' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => document.documentElement.classList.contains('stage-ready'), null, { timeout: 120000 });
  await page.waitForTimeout(3500);
  for (const [label, selector, offset = 0, wait = 2600, runTime = null] of targets) {
    await page.evaluate(
      ([sel, off]) => {
        const el = sel ? document.querySelector(sel) : null;
        const y = el ? el.getBoundingClientRect().top + window.scrollY + off * window.innerHeight : off;
        window.scrollTo(0, y);
      },
      [selector, offset],
    );
    if (runTime !== null) {
      await page.waitForFunction(() => window.tkStage?.runDuration != null, null, { timeout: 120000 });
      await page.waitForTimeout(1500);
      await page.evaluate((t) => window.tkStage?.seekRun(t), runTime);
    }
    await page.waitForTimeout(wait);
    await page.screenshot({ path: `${out}/${name}-${label}.png`, timeout: 120000 });
    console.log(`${name}-${label}`);
  }
  if (errors.length) console.error(`${name} errors:\n  ${errors.join('\n  ')}`);
  await page.close();
  return errors.length;
}

const desktop = [
  ['01-hero', null, 0],
  ['02-mission', '#mission', 0.1],
  ['03-tk1', '#tk1', 0.3, 4000],
  ['04-intel', '#intelligence', 0.3, 4000],
  ['05-intel-pick', '#intelligence', 0.8, 4000, 33],
  ['06-bench', '#kinebench', 0],
  ['07-deck', '[data-deck]', -0.2],
  ['08-hand1', '#hand1', 0.3, 5200],
  ['09-glove1', '#glove1', 0.3, 5200],
  ['10-dog1', '#dog1', 0.3, 5200],
  ['11-research', '#research', 0.1],
  ['12-close', '[data-close]', 0.2],
  // Back up the page: the stage must return to the run and to the tk1.
  ['13-up-hand1', '#hand1', 0.3, 5200],
  ['14-up-intel-end', '#intelligence', 0.5, 5000, 42],
  ['15-up-tk1', '#tk1', 0.3, 4000],
];

const only = process.env.ONLY;
let totalErrors = 0;
totalErrors += await run('desktop', { width: 1440, height: 900 }, only ? desktop.filter(([l]) => l.includes(only)) : desktop);
if (!only) {
  totalErrors += await run('mobile', { width: 390, height: 844 }, desktop.slice(0, 12));
}
await browser.close();
if (totalErrors) process.exitCode = 1;
