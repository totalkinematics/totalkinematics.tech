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
      await page.waitForTimeout(1500);
      await page.evaluate((t) => window.tkStage?.seekRun(t), runTime);
    }
    await page.waitForTimeout(wait);
    await page.screenshot({ path: `${out}/${name}-${label}.png`, timeout: 120000 });
    console.log(`${name}-${label}`);
  }
  if (errors.length) console.log(`${name} errors:\n  ${errors.join('\n  ')}`);
  await page.close();
}

const desktop = [
  ['01-hero', null, 0],
  ['02-mission', '#mission', 0.1],
  ['03-tk1', '#tk1', 0],
  ['04-legs', '[data-chapter="legs"]', 0.3],
  ['05-arms', '[data-chapter="arms"]', 0.3],
  ['06-head', '[data-chapter="head"]', 0.3],
  ['07-torso', '[data-chapter="torso"]', 0.3],
  ['09-intel', '#intelligence', 0.3, 4000, 5],
  ['10-intel-walk', '#intelligence', 0.5, 4000, 17],
  ['11-intel-pick', '#intelligence', 0.8, 4000, 33],
  ['14-bench', '#kinebench', 0],
  ['14b-deck', '[data-deck]', -0.2],
  ['15-research', '#research', 0.2],
  ['16-hand1', '#hand1', 0.3, 5200],
  ['16b-glove1', '#glove1', 0.3, 5200],
  ['16c-dog1', '#dog1', 0.3, 5200],
  ['17-close', '[data-close]', 0.2],
  // Back up the page: the stage must return to the run and to the TK1.
  ['18-up-dog1', '#dog1', 0.3, 5200],
  ['19-up-intel-end', '#intelligence', 0.5, 5000, 42],
  ['20-up-torso', '[data-chapter="torso"]', 0.3, 4000],
];

const only = process.env.ONLY;
await run('desktop', { width: 1440, height: 900 }, only ? desktop.filter(([l]) => l.includes(only)) : desktop);
if (!only) {
  await run('mobile', { width: 390, height: 844 }, [
    ['01-hero', null, 0],
    ['02-mission', '#mission', 0.1],
    ['04-legs', '[data-chapter="legs"]', 0.4],
    ['10-intel-walk', '#intelligence', 0.5, 4000, 17],
    ['14b-deck', '[data-deck]', -0.2],
    ['15-research', '#research', 0.1],
    ['16-hand1', '#hand1', 0.4, 5200],
    ['16b-glove1', '#glove1', 0.4, 5200],
    ['16c-dog1', '#dog1', 0.4, 5200],
  ]);
}
await browser.close();
