// Checks of the page's behaviour that screenshots do not show, against a running server:
//   node scripts/checks.mjs [url]   (CHROMIUM as for shots.mjs; ONLY=name,name runs some)
// Each prints PASS or FAIL; the exit code is 1 if any failed. Serve the build with `npx wrangler dev`, which
// applies dist/_headers as Cloudflare does; `astro preview` sends no headers, so the header checks fail there.
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import sharp from 'sharp';

const expectedTaskCount = JSON.parse(readFileSync(new URL('../src/data/kinebench.json', import.meta.url), 'utf8')).oracle.length;

const url = process.argv[2] ?? process.env.URL ?? 'http://localhost:8787/';
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const only =
  process.env.ONLY !== undefined
    ? process.env.ONLY.split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : null;
const registeredChecks = new Set();
const ranChecks = new Set();
let failed = 0;

let checkPages = [];

async function check(name, body, { ignoreProblems = null } = {}) {
  registeredChecks.add(name);
  if (only && !only.includes(name)) return;
  ranChecks.add(name);
  checkPages = [];
  try {
    let problem = await body();
    const unexpected = checkPages
      .flatMap((p) => p.problems)
      .filter((m) => !(ignoreProblems && ignoreProblems.test(m)));
    if (!problem && unexpected.length) problem = `runtime/CSP error: ${unexpected.slice(0, 3).join(' | ')}`;
    if (problem) failed++;
    console.log(`${problem ? 'FAIL' : 'PASS'} ${name}${problem ? `: ${problem}` : ''}`);
  } catch (error) {
    failed++;
    const msg = error instanceof Error ? error.message : String(error);
    console.log(`FAIL ${name}: ${msg.split('\n')[0]}`);
  } finally {
    for (const page of checkPages) {
      if (!page.isClosed()) await page.close().catch(() => {});
    }
    checkPages = [];
  }
}

/** A page that records errors and Content-Security-Policy violations. */
async function open({ allow404 = false, ...options } = {}) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, ...options });
  page.problems = [];
  page.on('pageerror', (e) => page.problems.push(e.message));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    const loc = m.location()?.url;
    // Only ignore the intentional /no-such-page document 404 when the caller opts in.
    if (allow404 && /status of 404/.test(text)) {
      try {
        if (!loc || new URL(loc).pathname === '/no-such-page') return;
      } catch {
        // non-URL console location: keep error
      }
    }
    page.problems.push(loc ? `${text} (${loc})` : text);
  });
  if (options.javaScriptEnabled !== false) {
    await page.addInitScript(() =>
      document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP blocked ${e.blockedURI} (${e.effectiveDirective})`)),
    );
  }
  checkPages.push(page);
  return page;
}

async function ready(page, path = '/') {
  await page.goto(new URL(path, url).href, { waitUntil: 'load' });
  await page.waitForFunction(() => document.documentElement.classList.contains('stage-ready'), null, { timeout: 120000 });
  await page.waitForTimeout(2000);
}

const scrollTo = (page, selector) => page.evaluate((s) => document.querySelector(s).scrollIntoView(), selector);

async function flipMotion(page, reducedMotion) {
  await page.emulateMedia({ reducedMotion });
  const want = reducedMotion === 'reduce';
  // Chromium evaluates MediaQueryList changes on the next rendering frame and dispatches `change` as a macrotask;
  // under heavy SwiftShader load a single frame can take several seconds. Do not swallow timeouts.
  await page.waitForFunction((expected) => window.tkStage?.reducedMotion === expected, want, { polling: 250, timeout: 20000 });
  await page.evaluate(() => new Promise((r) => setTimeout(r, 0)));
}

const activeTabIndex = (p) =>
  p.evaluate(() => [...document.querySelectorAll('#kinebench [data-tick]')].findIndex((b) => b.getAttribute('aria-selected') === 'true'));

const currentDwell = (p) =>
  p.evaluate(() => parseFloat(getComputedStyle(document.querySelector('[data-deck]')).getPropertyValue('--dwell')) || 4200);

const deckDiag = (p) =>
  p.evaluate(() => {
    const deck = document.querySelector('[data-deck]');
    const toggle = deck?.querySelector('[data-deck-toggle]');
    const rect = deck?.getBoundingClientRect();
    const inView = rect ? rect.top <= window.innerHeight * 0.8 && rect.bottom >= window.innerHeight * 0.2 : false;
    return {
      scrollY: Math.round(window.scrollY),
      deckTop: rect ? Math.round(rect.top) : null,
      inView,
      classes: deck?.className ?? null,
      waiting: deck?.classList.contains('waiting') ?? null,
      paused: deck?.classList.contains('paused') ?? null,
      label: toggle?.getAttribute('aria-label') ?? null,
      text: toggle?.textContent?.trim() ?? null,
    };
  });

/** Scroll [data-deck] cleanly into view and wait for its reveal transition and two animation frames with stable scrollY. */
async function settleDeck(page, { expectActive = true } = {}) {
  await page.evaluate(() => {
    window.__deckStable = null;
    window.__deckRescrolls = 0;
    document.querySelector('[data-deck]').scrollIntoView({ block: 'center', behavior: 'instant' });
  });
  await page.waitForFunction(
    (needActive) => {
      const deck = document.querySelector('[data-deck]');
      if (!deck) return false;
      const y = Math.round(window.scrollY);
      const rect = deck.getBoundingClientRect();
      const top = Math.round(rect.top);
      const inView = rect.top <= window.innerHeight * 0.8 && rect.bottom >= window.innerHeight * 0.2;
      if (!inView) {
        window.__deckStable = null;
        if (window.__deckRescrolls < 2) {
          window.__deckRescrolls++;
          deck.scrollIntoView({ block: 'center', behavior: 'instant' });
        }
        return false;
      }
      // Wait for [data-reveal]'s 1.2s transform/opacity transition to finish so Playwright's click
      // stability check never falls back to retry #1 (`scrollIntoView({ block: 'end' })`, which
      // drops deckTop below the 80% ScrollTrigger line and re-engages the 'screen' hold).
      const revealSettled = getComputedStyle(deck).transform === 'none' && deck.getAnimations().length === 0;
      if (!revealSettled || (needActive && deck.classList.contains('waiting'))) {
        window.__deckStable = null;
        return false;
      }
      if (window.__deckStable && window.__deckStable.y === y && window.__deckStable.top === top) {
        window.__deckStable.frames++;
        return window.__deckStable.frames >= 2;
      }
      window.__deckStable = { y, top, frames: 1 };
      return false;
    },
    expectActive,
    { timeout: 30000 },
  );
}

/** One pixel of a screenshot, as [r, g, b]. */
async function pixel(page, x, y) {
  const { data } = await sharp(await page.screenshot()).extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  return [...data.subarray(0, 3)];
}

/** WCAG 2.1 relative-luminance contrast ratio between two sRGB triples. */
function contrastRatio(rgbA, rgbB) {
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const [l1, l2] = [lum(rgbA), lum(rgbB)].sort((a, b) => b - a);
  return (l1 + 0.05) / (l2 + 0.05);
}

/** Parse computed CSS rgb(...) / rgba(...) into [r, g, b, a]. */
function parseCssRgb(str) {
  const m = str.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
}

/** Composite a foreground [r, g, b, a] colour over an opaque background [r, g, b]. */
function compositeRgb(fg, bg) {
  const a = fg[3] ?? 1;
  return [0, 1, 2].map((i) => Math.round(fg[i] * a + bg[i] * (1 - a)));
}

/** A response's status, headers, and optional text body, asking with a given Host header. */
function fetchResp(path, host, readBody = false) {
  const target = new URL(path, url);
  const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(target, { method: 'GET', headers: host ? { host } : {}, timeout: 10000 }, (res) => {
      if (!readBody) {
        res.resume();
        resolve({ status: res.statusCode, headers: res.headers, body: '' });
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => {
      req.destroy(new Error(`GET ${path} timed out after 10 s`));
    });
    req.on('error', reject);
    req.end();
  });
}

const SECURITY = [
  'content-security-policy',
  'strict-transport-security',
  'x-content-type-options',
  'referrer-policy',
  'x-frame-options',
  'cross-origin-opener-policy',
  'permissions-policy',
];

await check('headers', async () => {
  let astroAssetPath = null;
  for (const [path, expectedStatus] of [
    ['/', 200],
    ['/no-such-page', 404],
    ['/tk1/model.json', 200],
    ['/tk1/model.bin.gz', 200],
  ]) {
    const { status, headers, body } = await fetchResp(path, undefined, path === '/');
    if (status !== expectedStatus) return `${path} returned HTTP ${status}, expected ${expectedStatus}`;
    if (path === '/') {
      const m = body.match(/\/_astro\/[A-Za-z0-9._-]+\.(?:css|js)/);
      if (m) astroAssetPath = m[0];
    }
    const missing = SECURITY.filter((h) => !headers[h]);
    if (missing.length) return `${path} has no ${missing.join(', ')}`;
    const csp = headers['content-security-policy'];
    const scriptSrc = csp.match(/script-src[^;]*/)?.[0] ?? '';
    if (!/'sha256-/.test(scriptSrc)) return `${path}: script-src holds no hash`;
    if (/'unsafe-inline'|'unsafe-eval'/.test(scriptSrc)) return `${path}: script-src allows unsafe directive (${scriptSrc})`;
    for (const required of ["default-src 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'none'", "frame-ancestors 'none'"]) {
      if (!csp.includes(required)) return `${path}: CSP missing ${required}`;
    }
    if (!/max-age=31536000;\s*includeSubDomains/i.test(headers['strict-transport-security'])) {
      return `${path}: weak HSTS ${JSON.stringify(headers['strict-transport-security'])}`;
    }
    if (headers['x-content-type-options'] !== 'nosniff') {
      return `${path}: bad X-Content-Type-Options ${JSON.stringify(headers['x-content-type-options'])}`;
    }
    if (headers['x-frame-options'] !== 'DENY') {
      return `${path}: bad X-Frame-Options ${JSON.stringify(headers['x-frame-options'])}`;
    }
    if (headers['referrer-policy'] !== 'strict-origin-when-cross-origin') {
      return `${path}: bad Referrer-Policy ${JSON.stringify(headers['referrer-policy'])}`;
    }
    if (headers['cross-origin-opener-policy'] !== 'same-origin') {
      return `${path}: bad COOP ${JSON.stringify(headers['cross-origin-opener-policy'])}`;
    }
    const own = !new URL(url).hostname.endsWith('.workers.dev');
    if (own && headers['x-robots-tag']) return `${path} is marked ${headers['x-robots-tag']} on its own domain`;
    if (!own && headers['x-robots-tag'] !== 'noindex') return `${path} on the workers.dev copy is not marked noindex`;
  }
  if (!astroAssetPath) return 'could not locate a /_astro/* asset link in / HTML';
  const asset = await fetchResp(astroAssetPath);
  if (asset.status !== 200) return `${astroAssetPath} returned HTTP ${asset.status}`;
  if (asset.headers['cache-control'] !== 'public, max-age=31536000, immutable') {
    return `${astroAssetPath}: bad Cache-Control ${JSON.stringify(asset.headers['cache-control'])}`;
  }
  // Only a local server answers for any host; against the live site, run this check on the workers.dev copy itself.
  if (!['localhost', '127.0.0.1'].includes(new URL(url).hostname)) return;
  for (const host of ['totalkinematics-tech.example.workers.dev', 'v1-totalkinematics-tech.example.workers.dev']) {
    const copy = await fetchResp('/', host);
    if (copy.headers['x-robots-tag'] !== 'noindex') return `${host} is not marked noindex`;
  }
});

await check('csp', async () => {
  const page = await open();
  await ready(page);
  // Bring in every model and the recorded run with condition waits, so each fetch and shader runs under the policy without fixed-sleep flakes.
  for (const [selector, asset] of [
    ['#intelligence', 'run'],
    ['#kinebench', null],
    ['#hand1', 'hand1'],
    ['#glove1', 'glove1'],
    ['#dog1', 'dog1'],
  ]) {
    await scrollTo(page, selector);
    if (!asset) continue;
    await page
      .waitForFunction(
        (name) => (name === 'run' ? window.tkStage.runDuration != null : window.tkStage.models.has(name)),
        asset,
        { polling: 200, timeout: 60000 },
      )
      .catch(() => {});
  }
  const loaded = await page.evaluate(() => [...window.tkStage.models.keys()].sort().join() + (window.tkStage.runDuration ? ',run' : ''));
  const ran = await page.evaluate(() => document.documentElement.classList.contains('js'));
  await page.close();
  const page404 = await open({ allow404: true });
  const res404 = await page404.goto(new URL('/no-such-page', url).href, { waitUntil: 'load' });
  const info404 = await page404.evaluate(() => ({
    ran: document.documentElement.classList.contains('js'),
    hasH1: Boolean(document.querySelector('h1')?.textContent?.trim()),
    hasHomeLink: Boolean(document.querySelector('a[href="/"]')),
    noindex: document.querySelector('meta[name="robots"]')?.getAttribute('content') === 'noindex',
    hasCanonical: Boolean(document.querySelector('link[rel="canonical"]')),
    hasOgUrl: Boolean(document.querySelector('meta[property="og:url"]')),
  }));
  await page404.close();
  const problems = [...page.problems, ...page404.problems];
  if (problems.length) return problems.slice(0, 3).join(' | ');
  if (res404?.status() !== 404) return `/no-such-page returned HTTP ${res404?.status()}, expected 404`;
  if (!ran || !info404.ran) return 'the inline script did not run';
  if (!info404.hasH1 || !info404.hasHomeLink || !info404.noindex || info404.hasCanonical || info404.hasOgUrl) {
    return `bad 404 page metadata/a11y: ${JSON.stringify(info404)}`;
  }
  if (loaded !== 'dog1,glove1,hand1,tk1,run') return `loaded only ${loaded}`;
});

await check('no-silent-404', async () => {
  const page = await open();
  await page.goto(url, { waitUntil: 'load' });
  await page.evaluate(() => fetch('/definitely-missing-asset-check').catch(() => {}));
  await page.waitForTimeout(200);
  const idx = page.problems.findIndex((m) => /status of 404/.test(m));
  if (idx !== -1) page.problems.splice(idx, 1);
  await page.close();
  if (idx === -1) return 'open() silently ignored an unexpected HTTP 404 console error';
});

await check('cloudflare-beacon', async () => {
  // Cloudflare's edge adds its Web Analytics beacon to the page for browsers (curl never sees it): a module script
  // from static.cloudflareinsights.com that posts to /cdn-cgi/rum. wrangler dev adds nothing, so put the tag in as
  // the edge does and answer for Cloudflare. Against the live site the csp check sees the real one.
  if (!['localhost', '127.0.0.1'].includes(new URL(url).hostname)) return;
  const page = await open();
  await page.route(new URL('/', url).href, async (route) => {  // the page goto loads, with or without a trailing slash
    const response = await route.fetch();
    const tag = '<script type="module" src="https://static.cloudflareinsights.com/beacon.min.js/check" crossorigin="anonymous"></script>';
    await route.fulfill({ response, body: (await response.text()).replace('</body>', `${tag}</body>`) });
  });
  await page.route('https://static.cloudflareinsights.com/**', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      headers: { 'access-control-allow-origin': '*' },
      body: "fetch('/cdn-cgi/rum', { method: 'POST', body: '{}' }).then(() => (window.beaconSent = true));",
    }),
  );
  await page.route('**/cdn-cgi/rum', (route) => route.fulfill({ status: 204 }));
  await ready(page);
  const sent = await page.waitForFunction(() => window.beaconSent, null, { timeout: 10000 }).then(() => true, () => false);
  await page.close();
  if (page.problems.length) return page.problems.slice(0, 2).join(' | ');
  if (!sent) return "Cloudflare's analytics beacon did not report";
});

/** Count bright foreground pixels inside a rectangle of a screenshot (e.g. rendered robot geometry). */
async function brightPixels(page, rect, threshold = 40) {
  const { data, info } = await sharp(await page.screenshot()).extract(rect).raw().toBuffer({ resolveWithObject: true });
  let count = 0;
  for (let i = 0; i < data.length; i += info.channels) {
    if (data[i] > threshold || data[i + 1] > threshold || data[i + 2] > threshold) count++;
  }
  return count;
}

await check('context-restored', async () => {
  const page = await open();
  await ready(page);
  // Above the floor's far edge, right of the title: the stage's clear colour, plus the hero robot area.
  const heroRect = { left: 500, top: 80, width: 850, height: 760 };
  const before = await pixel(page, 1380, 160);
  const brightBefore = await brightPixels(page, heroRect);
  const lose = await page.evaluateHandle(() => window.tkStage.renderer.getContext().getExtension('WEBGL_lose_context'));
  await page.evaluate((e) => e.loseContext(), lose);
  await page.waitForTimeout(500);
  await page.evaluate((e) => e.restoreContext(), lose);
  await page.waitForTimeout(2500);
  const after = await pixel(page, 1380, 160);
  const brightAfter = await brightPixels(page, heroRect);
  await page.close();
  if (after.some((v, i) => Math.abs(v - before[i]) > 2)) return `background ${after} after the context came back, ${before} before`;
  if (brightBefore < 1000) return `too few robot pixels before loss (${brightBefore})`;
  if (brightAfter < brightBefore * 0.5) return `robot geometry did not redraw after restore (${brightAfter} bright px vs ${brightBefore} before)`;
});

await check(
  'load-retried',
  async () => {
    const page = await open();
    let tries = 0;
    await page.route('**/hand1/model.bin.gz', (route) => (tries++ === 0 ? route.abort('internetdisconnected') : route.continue()));
    await ready(page);
    await scrollTo(page, '#kinebench');
    await page.waitForTimeout(1000);
    await scrollTo(page, '#hand1');
    const loaded = await page
      .waitForFunction(() => window.tkStage.models.has('hand1'), null, { timeout: 20000 })
      .then(() => true, () => false);
    await page.close();
    if (!loaded) return `hand1 still missing 20 s after its first download failed (${tries} tries)`;
  },
  { ignoreProblems: /ERR_INTERNET_DISCONNECTED|Failed to fetch|Failed to load resource/i },
);

await check('drag-released', async () => {
  const page = await open();
  await ready(page);
  const at = await page.evaluate(() => {
    const r = document.querySelector('[data-drag]').getBoundingClientRect();
    return [r.left + r.width * 0.7, r.top + r.height * 0.5];
  });
  const dragging = () => page.evaluate(() => document.documentElement.classList.contains('dragging'));
  const problems = [];
  // After stage-ready, the invisible .loader must never intercept Hero drag or allow selecting invisible text.
  await page
    .waitForFunction(() => getComputedStyle(document.querySelector('.loader')).opacity === '0', null, { timeout: 10000 })
    .catch(() => {});
  const loader = await page.evaluate(() => {
    const el = document.querySelector('.loader');
    const drag = document.querySelector('[data-drag]');
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    const style = getComputedStyle(el);
    return {
      cx,
      cy,
      opacity: style.opacity,
      visibility: style.visibility,
      pointerEvents: style.pointerEvents,
      userSelect: style.userSelect,
      hitIsDrag: hit === drag,
      hitClass: hit?.className ?? null,
    };
  });
  if (!loader.hitIsDrag || loader.pointerEvents !== 'none' || loader.userSelect !== 'none' || loader.visibility !== 'hidden') {
    problems.push(`loader blocks drag after stage-ready: ${JSON.stringify(loader)}`);
  }
  await page.mouse.move(loader.cx, loader.cy);
  await page.mouse.down();
  await page.mouse.move(loader.cx - 80, loader.cy);
  const loaderDrag = await page.evaluate(() => ({
    dragging: document.documentElement.classList.contains('dragging'),
    stageActive: window.tkStage.drag.active,
    selection: window.getSelection()?.toString() ?? '',
  }));
  await page.mouse.up();
  if (!loaderDrag.dragging || !loaderDrag.stageActive || loaderDrag.selection) {
    problems.push(`drag across loader coordinates failed: ${JSON.stringify(loaderDrag)}`);
  }
  for (const what of ['blur', 'pointercancel']) {
    await page.mouse.move(at[0], at[1]);
    await page.mouse.down();
    await page.mouse.move(at[0] + 40, at[1]);
    if (!(await dragging())) problems.push(`no drag before ${what}`);
    await page.evaluate((w) => window.dispatchEvent(w === 'blur' ? new Event('blur') : new PointerEvent(w, { pointerType: 'mouse' })), what);
    if (await dragging()) problems.push(`still dragging after ${what}`);
    await page.mouse.up();
  }
  // Right-click (button 2) must not engage drag mode, and a pointermove with buttons=0 must release any active drag.
  await page.evaluate(([x, y]) => {
    document.querySelector('[data-drag]').dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', button: 2, buttons: 2, clientX: x, clientY: y, bubbles: true }));
  }, at);
  if (await dragging()) problems.push('right-click started drag');
  await page.mouse.move(at[0], at[1]);
  await page.mouse.down();
  if (!(await dragging())) problems.push('primary click did not start drag');
  await page.evaluate(([x, y]) => {
    window.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', buttons: 0, clientX: x + 200, clientY: y }));
  }, at);
  if (await dragging()) problems.push('still dragging after pointermove with buttons=0');
  await page.mouse.up();
  await page.close();
  return problems.join(', ');
});

await check('pixel-ratio', async () => {
  const page = await open();
  await ready(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
  // A browser zoom changes the ratio and fires resize. Emulation fires neither resize nor the change of a
  // resolution query (which is how the stage hears of a move to another screen), so send what a zoom sends.
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await page.waitForTimeout(1000);
  const [ratio, width] = await page.evaluate(() => [window.tkStage.renderer.getPixelRatio(), document.querySelector('[data-stage-canvas]').width]);
  await page.close();
  if (ratio !== 2 || width !== 2880) return `pixel ratio ${ratio}, canvas ${width} px wide, on a 2x screen 1440 px wide`;
});

await check(
  'dispose-aborts',
  async () => {
    const page = await open();
    let binHits = 0;
    await page.route('**/tk1/model.json', (route) => route.fulfill({ status: 404, body: 'not found' }));
    await page.route('**/tk1/model.bin.gz', (route) => {
      binHits++;
      return route.fulfill({ status: 503, body: 'unavailable' });
    });
    await page.goto(url, { waitUntil: 'load' });
    const fellBack = await page
      .waitForFunction(() => document.documentElement.classList.contains('no-webgl'), null, { timeout: 15000 })
      .then(() => true, () => false);
    const hitsAtDispose = binHits;
    await page.waitForTimeout(3500);
    const hitsAfter = binHits;
    await page.close();
    if (!fellBack) return 'stage did not fall back to no-webgl after tk1/model.json 404';
    if (hitsAtDispose < 1) return `expected at least 1 initial model.bin.gz request, got ${hitsAtDispose}`;
    if (hitsAfter !== hitsAtDispose) return `disposed stage kept retrying model.bin.gz (${hitsAtDispose} at dispose -> ${hitsAfter} after 3.5 s)`;
  },
  { ignoreProblems: /\/tk1\/model\.(json|bin\.gz): (404|503)|status of 503|Failed to load resource/i },
);

await check('reverse-scroll-plot', async () => {
  // Desktop viewport (> 900px) sized modestly so SwiftShader finishes all 28 clamped-dt plot frames quickly.
  const page = await open({ viewport: { width: 920, height: 480 } });
  await ready(page);
  await scrollTo(page, '#intelligence');
  await page.waitForFunction(() => window.tkStage.runDuration != null, null, { polling: 250, timeout: 120000 });
  await scrollTo(page, '#hand1');
  await page.waitForFunction(
    () => window.tkStage.models.has('hand1') && window.tkStage.current === window.tkStage.models.get('hand1'),
    null,
    { polling: 250, timeout: 120000 },
  );
  await page.evaluate(() => {
    const el = document.querySelector('#intelligence');
    window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY + 0.5 * window.innerHeight);
  });
  // Plot draws in over 2.8 s of clamped frame dt; wait until plotting completes while at === 1 (halt === 1).
  await page
    .waitForFunction(
      () => {
        const stage = window.tkStage;
        const tk1 = stage?.models.get('tk1');
        return stage?.current === tk1 && stage.shot.run && stage.at === 1 && tk1.plot >= 1;
      },
      null,
      { polling: 250, timeout: 120000 },
    )
    .catch(() => {});
  const state = await page.evaluate(() => {
    const stage = window.tkStage;
    const tk1 = stage.models.get('tk1');
    const drawn = tk1.plotted.reduce((sum, g) => sum + Math.min(g.drawRange.count, g.getAttribute('position').count), 0);
    const total = tk1.plotted.reduce((sum, g) => sum + g.getAttribute('position').count, 0);
    const incomplete = tk1.plotted.filter((g) => g.drawRange.count < g.getAttribute('position').count).length;
    return {
      currentIsTk1: stage.current === tk1,
      shotRun: stage.shot.run,
      at: stage.at,
      plot: tk1.plot,
      drawn,
      total,
      incomplete,
    };
  });
  await page.close();
  if (!state.currentIsTk1 || !state.shotRun || state.at !== 1) {
    return `stage did not return to settled #intelligence run: ${JSON.stringify(state)}`;
  }
  if (state.plot !== 1 || state.incomplete > 0 || state.total < 100000 || state.drawn !== state.total) {
    return `tk1 wireframe froze on reverse scroll into #intelligence: ${JSON.stringify(state)}`;
  }
});

await check('breakpoint', async () => {
  for (const width of [899, 900, 901]) {
    const page = await open({ viewport: { width, height: 800 }, reducedMotion: 'reduce' });
    await ready(page);
    const state = await page.evaluate(() => ({
      narrow: window.tkStage.narrow,
      css: window.matchMedia('(max-width: 900px)').matches,
      offsetX: window.tkStage.camera.view?.offsetX ?? 0,
    }));
    await page.close();
    if (state.narrow !== state.css) return `at ${width} px: stage.narrow=${state.narrow} disagrees with CSS max-width:900px (${state.css})`;
    if (state.css && state.offsetX !== 0) return `at ${width} px: phone layout got desktop camera offsetX=${state.offsetX}`;
    if (!state.css && state.offsetX >= 0) return `at ${width} px: desktop layout missing camera view shift (offsetX=${state.offsetX})`;
  }
});

await check('reduced-motion-idle', async () => {
  const page = await open({ reducedMotion: 'reduce' });
  await ready(page);
  const dragBefore = await page.evaluate(() => ({
    display: getComputedStyle(document.querySelector('.drag')).display,
    cursor: getComputedStyle(document.querySelector('.drag')).cursor,
    dragging: document.documentElement.classList.contains('dragging'),
  }));
  await page.mouse.move(900, 450);
  await page.mouse.down();
  await page.mouse.move(980, 450);
  const dragMid = await page.evaluate(() => ({
    display: getComputedStyle(document.querySelector('.drag')).display,
    cursor: getComputedStyle(document.querySelector('.drag')).cursor,
    dragging: document.documentElement.classList.contains('dragging'),
  }));
  await page.mouse.up();
  const frame = () => page.evaluate(() => window.tkStage.renderer.info.render.frame);
  const idle = async () => {
    const start = await frame();
    await page.waitForTimeout(1500);
    return (await frame()) - start;
  };
  const atTop = await idle();
  const before = await frame();
  await scrollTo(page, '#hand1');
  await page.waitForFunction(() => window.tkStage.models.has('hand1'), null, { timeout: 20000 });
  await page.waitForTimeout(1500);
  const drawn = (await frame()) - before;
  const atHand = await idle();
  await page.close();
  if (dragBefore.display !== 'none' || dragBefore.cursor !== 'default' || dragMid.cursor !== 'default' || dragMid.dragging) {
    return `reduced-motion hero drag stayed active: before=${JSON.stringify(dragBefore)}, mid=${JSON.stringify(dragMid)}`;
  }
  if (atTop || atHand) return `${atTop} frames drawn at the top and ${atHand} at hand1 in 1.5 s with nothing moving`;
  if (!drawn) return 'nothing drawn when the shot changed to hand1';
});

await check('hero-scroll-cue', async () => {
  const page = await open({ reducedMotion: 'reduce' });
  await ready(page);
  const cue = await page.evaluate(() => {
    const scroll = document.querySelector('.hero .scroll');
    const tick = scroll.querySelector('.tick');
    const scrollStyle = getComputedStyle(scroll);
    const tickStyle = getComputedStyle(tick);
    const afterStyle = getComputedStyle(tick, '::after');
    const tickRect = tick.getBoundingClientRect();
    return {
      scrollOpacity: Number(scrollStyle.opacity),
      scrollVisibility: scrollStyle.visibility,
      tickBg: tickStyle.backgroundColor,
      tickRect: {
        left: tickRect.left,
        top: tickRect.top,
        width: tickRect.width,
        height: tickRect.height,
      },
      afterAnim: afterStyle.animationName,
      afterBg: afterStyle.backgroundColor,
      afterTop: parseFloat(afterStyle.top),
      afterHeight: parseFloat(afterStyle.height),
    };
  });
  const bg2 = [17, 17, 19]; // #111113 (--bg-2)
  const tickRgb = compositeRgb(parseCssRgb(cue.tickBg), bg2);
  const afterRgb = compositeRgb(parseCssRgb(cue.afterBg), bg2);
  const tickRatio = contrastRatio(tickRgb, bg2);
  const afterRatio = contrastRatio(afterRgb, bg2);
  const visTop = Math.max(0, cue.afterTop);
  const visBot = Math.min(cue.tickRect.height, cue.afterTop + cue.afterHeight);
  const visibleAfterH = Math.max(0, visBot - visTop);

  const shot = await page.screenshot();
  const sampleY = Math.round(cue.tickRect.top + cue.tickRect.height / 2);
  const stripLeft = Math.max(0, Math.floor(cue.tickRect.left) - 1);
  const stripWidth = Math.ceil(cue.tickRect.width) + 3;
  const { data: stripData, info: stripInfo } = await sharp(shot)
    .extract({ left: stripLeft, top: sampleY, width: stripWidth, height: 1 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { data: bgData } = await sharp(shot)
    .extract({ left: Math.max(0, Math.floor(cue.tickRect.left) - 12), top: sampleY, width: 1, height: 1 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const bgPx = [...bgData.subarray(0, 3)];
  let peakPx = [0, 0, 0];
  let bestRatio = 0;
  for (let i = 0; i < stripData.length; i += stripInfo.channels) {
    const px = [stripData[i], stripData[i + 1], stripData[i + 2]];
    const r = contrastRatio(px, bgPx);
    if (r > bestRatio) {
      bestRatio = r;
      peakPx = px;
    }
  }
  await page.close();

  if (cue.scrollOpacity !== 1 || cue.scrollVisibility !== 'visible') {
    return `reduced-motion hero scroll cue hidden: ${JSON.stringify(cue)}`;
  }
  if (cue.afterAnim !== 'none') {
    return `reduced-motion hero scroll cue still animates: animationName=${cue.afterAnim}`;
  }
  if (
    Number.isNaN(cue.afterTop) ||
    Number.isNaN(cue.afterHeight) ||
    cue.afterTop < 0 ||
    cue.afterTop + cue.afterHeight > cue.tickRect.height + 0.5 ||
    visibleAfterH < cue.tickRect.height - 0.5
  ) {
    return `reduced-motion hero .tick::after clipped (top=${cue.afterTop}, height=${cue.afterHeight}, tickHeight=${cue.tickRect.height}, visible=${visibleAfterH})`;
  }
  if (tickRatio < 3.0 || afterRatio < 3.0) {
    return `reduced-motion hero scroll cue contrast below 3:1 against #111113: tick=${tickRatio.toFixed(2)}:1 (${cue.tickBg}), after=${afterRatio.toFixed(2)}:1 (${cue.afterBg})`;
  }
  if (bestRatio < 3.0) {
    return `rendered reduced-motion hero scroll cue pixel contrast below 3:1: bg=${JSON.stringify(bgPx)}, peak=${JSON.stringify(peakPx)} (${bestRatio.toFixed(2)}:1)`;
  }
});

await check('reduced-motion-live', async () => {
  // (a) Load with no-preference, bring the deck into view, flip to reduce mid-visit:
  // deck halts rotation, #intelligence console snaps to finished run state, WebGL idles, and Hero drag disables cleanly.
  const pageA = await open({ reducedMotion: 'no-preference' });
  await ready(pageA);
  await settleDeck(pageA);
  const consoleBefore = await pageA.evaluate(() => {
    const intel = document.querySelector('#intelligence');
    return {
      total: intel.querySelectorAll('.row').length,
      shown: intel.querySelectorAll('.row.shown').length,
      expectedClock: `t+${Number(intel.dataset.run).toFixed(1).padStart(4, '0')} s`,
    };
  });
  await pageA.emulateMedia({ reducedMotion: 'reduce' });
  const idxBeforeReduce = await activeTabIndex(pageA);
  await pageA
    .waitForFunction(
      (expectedClock) =>
        window.tkStage?.reducedMotion === true &&
        document.querySelector('[data-deck]')?.classList.contains('waiting') &&
        document.querySelector('#intelligence [data-console-clock]')?.textContent?.trim() === expectedClock,
      consoleBefore.expectedClock,
      { polling: 250, timeout: 20000 },
    )
    .catch(() => {});
  const afterReduce = await pageA.evaluate(() => {
    const deck = document.querySelector('[data-deck]');
    const toggle = deck.querySelector('[data-deck-toggle]');
    const bar = deck.querySelector('.deck-bar');
    const intel = document.querySelector('#intelligence');
    return {
      stageReduced: window.tkStage.reducedMotion,
      toggleDisplay: getComputedStyle(toggle).display,
      barDisplay: getComputedStyle(bar).display,
      waiting: deck.classList.contains('waiting'),
      shown: intel.querySelectorAll('.row.shown').length,
      pending: intel.querySelectorAll('.row.pending').length,
      clock: intel.querySelector('[data-console-clock]').textContent?.trim(),
    };
  });
  const dwellA = await currentDwell(pageA);
  await pageA.waitForTimeout(dwellA + 1000);
  const idxAfterReduce = await activeTabIndex(pageA);
  if (
    !afterReduce.stageReduced ||
    afterReduce.toggleDisplay !== 'none' ||
    afterReduce.barDisplay !== 'none' ||
    !afterReduce.waiting ||
    idxAfterReduce !== idxBeforeReduce
  ) {
    return `flipping no-preference -> reduce did not halt deck: ${JSON.stringify({ afterReduce, idxBeforeReduce, idxAfterReduce })}`;
  }
  if (
    afterReduce.shown !== consoleBefore.total ||
    afterReduce.pending !== 0 ||
    afterReduce.clock !== consoleBefore.expectedClock
  ) {
    return `flipping no-preference -> reduce did not snap #intelligence console to finished run: ${JSON.stringify({ consoleBefore, afterReduce })}`;
  }
  await pageA.evaluate(() => window.scrollTo(0, 0));
  const settledA = await pageA
    .waitForFunction(
      () =>
        window.tkStage.visible &&
        window.tkStage.shot.model === 'tk1' &&
        !window.tkStage.shot.run &&
        window.tkStage.frames <= 0 &&
        !window.tkStage.running,
      null,
      { polling: 250, timeout: 30000 },
    )
    .then(() => true, () => false);
  const frameA = () => pageA.evaluate(() => window.tkStage.renderer.info.render.frame);
  const fStart = await frameA();
  await pageA.waitForTimeout(1500);
  const fDelta = (await frameA()) - fStart;
  const dragDisabled = await pageA.evaluate(() => {
    const drag = document.querySelector('[data-drag]');
    drag.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', button: 0, buttons: 1, clientX: 600, clientY: 450, bubbles: true }));
    return {
      display: getComputedStyle(drag).display,
      dragging: document.documentElement.classList.contains('dragging'),
      active: window.tkStage.drag.active,
    };
  });
  await pageA.close();
  if (!settledA || fDelta !== 0) return `WebGL did not halt after live flip to reduce (settled=${settledA}, frames=${fDelta})`;
  if (dragDisabled.display !== 'none' || dragDisabled.dragging || dragDisabled.active) {
    return `Hero drag stayed active after live flip to reduce: ${JSON.stringify(dragDisabled)}`;
  }

  // (b) Load with reduce, bring deck into view, flip to no-preference mid-visit:
  // deck toggle & rotation resume (and respect user pause across further toggles), WebGL resumes, and Hero drag works idempotently.
  const pageB = await open({ reducedMotion: 'reduce' });
  await ready(pageB);
  await settleDeck(pageB, { expectActive: false });
  const idxBeforeResume = await activeTabIndex(pageB);
  const dwellB = await currentDwell(pageB);
  await flipMotion(pageB, 'no-preference');
  const deckActive = await pageB
    .waitForFunction(() => !document.querySelector('[data-deck]').classList.contains('waiting'), null, { timeout: 10000 })
    .then(() => true, () => false);
  const afterResume = await pageB.evaluate(() => {
    const toggle = document.querySelector('[data-deck-toggle]');
    return {
      stageReduced: window.tkStage.reducedMotion,
      toggleDisplay: getComputedStyle(toggle).display,
      label: toggle.getAttribute('aria-label'),
    };
  });
  const advancedB = await pageB
    .waitForFunction(
      (prev) => [...document.querySelectorAll('#kinebench [data-tick]')].findIndex((b) => b.getAttribute('aria-selected') === 'true') !== prev,
      idxBeforeResume,
      { timeout: dwellB + 1500 },
    )
    .then(() => true, () => false);
  if (!deckActive || afterResume.stageReduced || afterResume.toggleDisplay === 'none' || afterResume.label !== 'Pause task rotation' || !advancedB) {
    return `flipping reduce -> no-preference did not resume deck rotation: ${JSON.stringify({ deckActive, afterResume, advancedB, diag: await deckDiag(pageB) })}`;
  }
  // User pause must survive a live reduce -> no-preference round-trip.
  await pageB.click('[data-deck-toggle]');
  const pausedIdxB = await activeTabIndex(pageB);
  const pausedDwellB = await currentDwell(pageB);
  await flipMotion(pageB, 'reduce');
  await flipMotion(pageB, 'no-preference');
  await pageB.waitForTimeout(pausedDwellB + 800);
  const pausedAfterTrip = { idx: await activeTabIndex(pageB), ...(await deckDiag(pageB)) };
  if (pausedAfterTrip.idx !== pausedIdxB || !pausedAfterTrip.paused || pausedAfterTrip.label !== 'Play task rotation') {
    return `user pause lost across live reduce -> no-preference toggle: expected idx=${pausedIdxB}, got ${JSON.stringify(pausedAfterTrip)}`;
  }

  // (c) Scroll back to Hero: WebGL animates again and 300px Hero drag engages html.dragging cleanly (even after duplicate enableDrag),
  // then flipping to reduce mid-drag releases html.dragging cleanly.
  await pageB.evaluate(() => window.scrollTo(0, 0));
  const fBeforeB = await pageB.evaluate(() => window.tkStage.renderer.info.render.frame);
  const webglResumed = await pageB
    .waitForFunction(
      (start) => window.tkStage.visible && window.tkStage.running && window.tkStage.renderer.info.render.frame > start + 4,
      fBeforeB,
      { polling: 250, timeout: 30000 },
    )
    .then(() => true, () => false);
  const dragSetup = await pageB.evaluate(() => {
    const drag = document.querySelector('[data-drag]');
    // Calling enableDrag again must be idempotent (no duplicate listeners).
    window.tkStage.enableDrag(drag);
    const r = drag.getBoundingClientRect();
    return {
      display: getComputedStyle(drag).display,
      cursor: getComputedStyle(drag).cursor,
      x: r.left + r.width * 0.4,
      y: r.top + r.height * 0.5,
    };
  });
  await pageB.mouse.move(dragSetup.x, dragSetup.y);
  await pageB.mouse.down();
  await pageB.mouse.move(dragSetup.x + 300, dragSetup.y);
  const dragActive = await pageB.evaluate(() => ({
    dragging: document.documentElement.classList.contains('dragging'),
    active: window.tkStage.drag.active,
    azimuth: window.tkStage.drag.azimuth,
  }));
  await pageB.emulateMedia({ reducedMotion: 'reduce' });
  await pageB
    .waitForFunction(() => window.tkStage?.reducedMotion === true && !document.documentElement.classList.contains('dragging'), null, {
      polling: 250,
      timeout: 20000,
    })
    .catch(() => {});
  const dragCancelled = await pageB.evaluate(() => ({
    dragging: document.documentElement.classList.contains('dragging'),
    active: window.tkStage.drag.active,
    azimuth: window.tkStage.drag.azimuth,
  }));
  await pageB.mouse.up();
  await pageB.close();
  if (!webglResumed) return 'WebGL did not resume animating after live flip reduce -> no-preference';
  if (dragSetup.display === 'none' || dragSetup.cursor !== 'grab' || !dragActive.dragging || !dragActive.active || Math.abs(dragActive.azimuth) < 10) {
    return `Hero drag did not re-enable after live flip reduce -> no-preference: ${JSON.stringify({ dragSetup, dragActive })}`;
  }
  if (dragCancelled.dragging || dragCancelled.active || dragCancelled.azimuth !== 0) {
    return `Hero drag did not cancel cleanly on mid-drag flip to reduce: ${JSON.stringify(dragCancelled)}`;
  }
});

await check('fetch-parallel', async () => {
  const page = await open();
  const times = {};
  page.on('request', (r) => (times[new URL(r.url()).pathname] ??= {}).start = Date.now());
  page.on('requestfinished', (r) => (times[new URL(r.url()).pathname] ??= {}).end = Date.now());
  await page.route(/\/(hand1\/model|scene\/scene)\.json$/, async (route) => {
    await new Promise((r) => setTimeout(r, 800));
    await route.continue();
  });
  await ready(page);
  await scrollTo(page, '#kinebench');
  await page.waitForFunction(() => window.tkStage.models.has('hand1') && window.tkStage.runDuration, null, { timeout: 30000 });
  await page.close();
  const late = [['/hand1/model.json', '/hand1/model.bin.gz'], ['/scene/scene.json', '/scene/scene.bin.gz']].filter(
    ([json, bin]) => !(times[bin]?.start < times[json]?.end),
  );
  if (late.length) return late.map(([json, bin]) => `${bin} waited for ${json}`).join(', ');
});

await check('shared-materials', async () => {
  const page = await open();
  await ready(page);
  for (const [selector, model] of [
    ['#hand1', 'hand1'],
    ['#glove1', 'glove1'],
    ['#dog1', 'dog1'],
  ]) {
    await scrollTo(page, selector);
    await page
      .waitForFunction((name) => window.tkStage.models.has(name), model, { polling: 200, timeout: 60000 })
      .catch(() => {});
  }
  const counts = await page.evaluate(() =>
    Object.fromEntries(
      [...window.tkStage.models].map(([name, model]) => {
        const materials = new Set();
        model.root.traverse((o) => o.material && materials.add(o.material));
        return [name, materials.size];
      }),
    ),
  );
  await page.close();
  if (Object.keys(counts).length < 4) return `loaded only ${Object.keys(counts).sort().join()}`;
  const many = Object.entries(counts).filter(([, n]) => n > 3);
  if (many.length) return many.map(([name, n]) => `${name} has ${n} materials`).join(', ');
});

await check('short-viewport', async () => {
  const page = await open({ viewport: { width: 1440, height: 600 }, reducedMotion: 'reduce' });
  await page.goto(url, { waitUntil: 'load' });
  const m = await page.evaluate(() => {
    const intel = document.querySelector('#intelligence');
    intel.scrollIntoView();
    const wrap = intel.querySelector('.wrap').getBoundingClientRect();
    const h2 = intel.querySelector('h2').getBoundingClientRect();
    const con = intel.querySelector('.console').getBoundingClientRect();
    const nav = document.querySelector('[data-nav] .bar').getBoundingClientRect();
    return { h2Top: h2.top, navBottom: nav.bottom, conBottom: con.bottom, wrapBottom: wrap.bottom };
  });
  await page.close();
  if (m.h2Top < m.navBottom) return `#intelligence heading top (${Math.round(m.h2Top)}) overlaps navbar bottom (${Math.round(m.navBottom)})`;
  if (m.conBottom > m.wrapBottom + 1) return `#intelligence console bottom (${Math.round(m.conBottom)}) clips viewport (${Math.round(m.wrapBottom)})`;
});

await check('mobile-mission', async () => {
  for (const viewport of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) {
    const page = await open({ viewport, reducedMotion: 'reduce' });
    await page.goto(url, { waitUntil: 'load' });
    const gap = await page.evaluate(() => {
      const items = [...document.querySelectorAll('#mission ol li')].map((li) => li.getBoundingClientRect());
      return items[1].top - items[0].bottom;
    });
    await page.close();
    if (gap < 16) return `at ${viewport.width}x${viewport.height}, #mission items do not stack cleanly (vertical gap ${Math.round(gap)} px)`;
  }
});

await check('console-reachable', async () => {
  const viewports = [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ];
  for (const viewport of viewports) {
    for (const mode of ['animated', 'reduce', 'no-js']) {
      const page = await open({
        viewport,
        reducedMotion: mode === 'reduce' ? 'reduce' : 'no-preference',
        javaScriptEnabled: mode !== 'no-js',
      });
      await page.goto(url, { waitUntil: 'load' });
      if (mode !== 'no-js') {
        await page.waitForFunction(() => document.documentElement.classList.contains('js'), null, { timeout: 15000 });
      }
      await page.evaluate(() => document.querySelector('#intelligence').scrollIntoView({ behavior: 'instant' }));
      const state = await page.evaluate(() => {
        const intel = document.querySelector('#intelligence');
        const con = intel.querySelector('.console');
        const task = intel.querySelector('[data-console-task]') ?? intel.querySelector('.row.user');
        const log = intel.querySelector('.log');
        const clock = intel.querySelector('[data-console-clock]')?.textContent?.trim() ?? '';
        const expectedClock = `t+${Number(intel.dataset.run).toFixed(1).padStart(4, '0')} s`;
        const conR = con.getBoundingClientRect();
        const taskR = task?.getBoundingClientRect();
        const logR = log.getBoundingClientRect();
        const logStyle = getComputedStyle(log);
        const taskVisiblePx = taskR
          ? Math.max(0, Math.min(taskR.bottom, conR.bottom) - Math.max(taskR.top, conR.top))
          : 0;
        const rows = [...log.querySelectorAll('.row')];
        const renderedRows = rows.filter((r) => getComputedStyle(r).display !== 'none');
        log.scrollTop = 0;
        const firstR = renderedRows[0]?.getBoundingClientRect();
        const firstVisibleAtTop = firstR
          ? Math.min(firstR.bottom, logR.bottom) - Math.max(firstR.top, logR.top) >= Math.min(10, firstR.height)
          : false;
        log.scrollTop = log.scrollHeight;
        const maxScrollTop = log.scrollTop;
        const lastR = renderedRows.at(-1)?.getBoundingClientRect();
        const lastVisibleAtBottom = lastR
          ? Math.min(lastR.bottom, logR.bottom) - Math.max(lastR.top, logR.top) >= Math.min(10, lastR.height)
          : false;
        const listEl = log.querySelector('ol');
        return {
          clock,
          expectedClock,
          taskText: task?.textContent?.trim() ?? '',
          taskHeight: taskR?.height ?? 0,
          taskVisiblePx,
          taskInsideLog: task ? log.contains(task) : false,
          logTag: log.tagName,
          listTag: listEl?.tagName ?? null,
          listRole: listEl?.getAttribute('role') ?? null,
          listItemsInList: listEl ? listEl.querySelectorAll(':scope > li').length : 0,
          logOverflowY: logStyle.overflowY,
          logMask: logStyle.maskImage,
          logRole: log.getAttribute('role'),
          logLabel: log.getAttribute('aria-label'),
          logTabindex: log.getAttribute('tabindex'),
          logScrollHeight: log.scrollHeight,
          logClientHeight: log.clientHeight,
          maxScrollTop,
          totalRows: rows.length,
          renderedCount: renderedRows.length,
          firstVisibleAtTop,
          lastVisibleAtBottom,
        };
      });
      await page.close();
      const ctx = `${viewport.width}x${viewport.height} ${mode}`;
      if (state.logTag === 'OL' || state.listTag !== 'OL' || state.listRole === 'region' || state.listItemsInList !== state.totalRows) {
        return `${ctx}: invalid console list/region ARIA structure (${JSON.stringify(state)})`;
      }
      if (!state.taskText.includes('Pick up the red bottle') || state.taskHeight <= 0 || state.taskVisiblePx < state.taskHeight - 1) {
        return `${ctx}: task prompt clipped or hidden (${JSON.stringify(state)})`;
      }
      if (state.taskInsideLog && state.logMask !== 'none') {
        return `${ctx}: task prompt sits under .log fade mask (${JSON.stringify(state)})`;
      }
      if (mode === 'reduce' || mode === 'no-js') {
        if (state.renderedCount !== state.totalRows) {
          return `${ctx}: expected all ${state.totalRows} rows rendered, got ${state.renderedCount}`;
        }
        if (!['auto', 'scroll'].includes(state.logOverflowY) || state.logMask !== 'none') {
          return `${ctx}: static console log not scrollable (${JSON.stringify(state)})`;
        }
        if (state.logRole !== 'region' || !state.logLabel || state.logTabindex !== '0') {
          return `${ctx}: scrollable console log missing keyboard/region a11y (${JSON.stringify(state)})`;
        }
        if (!state.firstVisibleAtTop || !state.lastVisibleAtBottom || (state.logScrollHeight > state.logClientHeight + 1 && state.maxScrollTop <= 0)) {
          return `${ctx}: static console rows not reachable by scrolling (${JSON.stringify(state)})`;
        }
        if (state.clock !== state.expectedClock) {
          return `${ctx}: clock was ${JSON.stringify(state.clock)}, expected ${JSON.stringify(state.expectedClock)}`;
        }
      }
    }
  }
});

await check('no-js-reduced', async () => {
  const page = await open({ viewport: { width: 1440, height: 900 }, javaScriptEnabled: false, reducedMotion: 'reduce' });
  await page.goto(url, { waitUntil: 'load' });
  const cdpNoJs = await page.context().newCDPSession(page);
  const { nodes: axNodesNoJs } = await cdpNoJs.send('Accessibility.getFullAXTree');
  const exposedTabpanels = axNodesNoJs.filter((n) => !n.ignored && n.role?.value === 'tabpanel').length;
  const exposedTabs = axNodesNoJs.filter((n) => !n.ignored && n.role?.value === 'tab').length;
  const noJs = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('#kinebench .card')].map((c) => {
      const s = getComputedStyle(c);
      const r = c.getBoundingClientRect();
      return {
        id: c.querySelector('.id')?.textContent?.trim() ?? '',
        opacity: s.opacity,
        visibility: s.visibility,
        role: c.getAttribute('role'),
        ariaHidden: c.getAttribute('aria-hidden'),
        top: Math.round(r.top),
        height: Math.round(r.height),
      };
    });
    return {
      loader: getComputedStyle(document.querySelector('.loader')).display,
      drag: getComputedStyle(document.querySelector('.drag')).display,
      deckBar: getComputedStyle(document.querySelector('#kinebench .deck-bar')).display,
      ticks: getComputedStyle(document.querySelector('#kinebench .ticks')).display,
      cards,
    };
  });
  await page.close();
  if (noJs.loader !== 'none' || noJs.drag !== 'none' || noJs.deckBar !== 'none' || noJs.ticks !== 'none') {
    return `no-js left inert controls visible: ${JSON.stringify(noJs)}`;
  }
  const visibleCards = noJs.cards.filter((c) => c.opacity === '1' && c.visibility === 'visible' && c.height > 0);
  const distinctTops = new Set(visibleCards.map((c) => c.top)).size;
  if (visibleCards.length !== expectedTaskCount || distinctTops !== expectedTaskCount) {
    return `no-js did not show all ${expectedTaskCount} KineBench tasks stacked cleanly: ${JSON.stringify(noJs.cards)}`;
  }
  if (exposedTabpanels > 0 && exposedTabs === 0) {
    return `no-js exposed ${exposedTabpanels} orphan tabpanel(s) with 0 tabs`;
  }

  const red = await open({ reducedMotion: 'reduce' });
  await red.goto(url, { waitUntil: 'load' });
  const anims = await red.evaluate(() => {
    const intel = document.querySelector('#intelligence');
    const duration = Number(intel.dataset.run);
    const totalRows = intel.querySelectorAll('.row').length;
    const shownBefore = intel.querySelectorAll('.row.shown').length;
    const clockBefore = intel.querySelector('[data-console-clock]').textContent?.trim();
    // Scroll partway into #intelligence (before arrival reaches LINE = 0.5) to confirm no mid-scroll console snap.
    const top = intel.getBoundingClientRect().top + window.scrollY;
    window.scrollTo(0, top - window.innerHeight * 0.7);
    return {
      row: getComputedStyle(document.querySelector('#intelligence .row.shown')).animationName,
      spin: getComputedStyle(document.querySelector('#intelligence .spin')).animationName,
      card: getComputedStyle(document.querySelector('#kinebench .card')).transitionDuration,
      stage: getComputedStyle(document.querySelector('.stage')).transitionDuration,
      loader: getComputedStyle(document.querySelector('.loader')).transitionDuration,
      expectedClock: `t+${duration.toFixed(1).padStart(4, '0')} s`,
      totalRows,
      shownBefore,
      clockBefore,
    };
  });
  await red.waitForTimeout(200);
  const intelMid = await red.evaluate(() => ({
    shownMid: document.querySelectorAll('#intelligence .row.shown').length,
    clockMid: document.querySelector('#intelligence [data-console-clock]').textContent?.trim(),
  }));
  await red.close();
  if (anims.row !== 'none' || anims.spin !== 'none' || anims.card !== '0s' || anims.stage !== '0s' || anims.loader !== '0s') {
    return `reduced-motion left animations/transitions: ${JSON.stringify(anims)}`;
  }
  if (
    anims.clockBefore !== anims.expectedClock ||
    anims.shownBefore !== anims.totalRows ||
    intelMid.clockMid !== anims.expectedClock ||
    intelMid.shownMid !== anims.totalRows
  ) {
    return `reduced-motion #intelligence console not initialized to finished state: before=${JSON.stringify(anims)}, mid=${JSON.stringify(intelMid)}`;
  }
});

await check('kinebench-a11y', async () => {
  const page = await open({ reducedMotion: 'reduce' });
  await ready(page);
  const cdpAx = await page.context().newCDPSession(page);
  const { nodes: axNodes } = await cdpAx.send('Accessibility.getFullAXTree');
  const axCarousel = axNodes.find(
    (n) =>
      !n.ignored &&
      (n.role?.value === 'region' || n.role?.value === 'group') &&
      n.properties?.some((p) => p.name === 'roledescription' && p.value?.value === 'carousel'),
  );
  const info = await page.evaluate(() => {
    const deck = document.querySelector('[data-deck]');
    const ticks = document.querySelector('#kinebench .ticks');
    const tab = ticks.querySelector('button');
    const firstId = document.querySelector('#kb-panel-0 .id')?.textContent?.trim();
    const scroll = document.querySelector('.hero .scroll');
    const navSvg = document.querySelector('[data-nav] .brand svg');
    const toggle = document.querySelector('[data-deck-toggle]');
    return {
      deckRole: deck.getAttribute('role'),
      deckRoledescription: deck.getAttribute('aria-roledescription'),
      deckLabel: deck.getAttribute('aria-label'),
      panelRole: document.querySelector('#kb-panel-0')?.getAttribute('role'),
      panelRoledescription: document.querySelector('#kb-panel-0')?.getAttribute('aria-roledescription'),
      role: ticks.getAttribute('role'),
      tabRole: tab.getAttribute('role'),
      tabLabel: tab.getAttribute('aria-label'),
      firstId,
      tabH: tab.getBoundingClientRect().height,
      scrollW: scroll.getBoundingClientRect().width,
      navHidden: navSvg.getAttribute('aria-hidden'),
      toggleReducedDisplay: toggle ? getComputedStyle(toggle).display : 'missing',
    };
  });
  await page.evaluate(() => {
    window.__focusSnap = null;
    document.querySelector('#kb-tab-1').addEventListener(
      'focus',
      (e) => {
        const el = e.currentTarget;
        window.__focusSnap = {
          ariaSelected: el.getAttribute('aria-selected'),
          tabindex: el.getAttribute('tabindex'),
          panelHidden: document.querySelector('#kb-panel-1').getAttribute('aria-hidden'),
        };
      },
      { once: true },
    );
  });
  await page.locator('#kb-tab-0').focus();
  await page.keyboard.press('Alt+ArrowRight');
  const altIgnored = await page.evaluate(() => document.querySelector('#kb-tab-0')?.getAttribute('aria-selected') === 'true');
  await page.keyboard.press('ArrowRight');
  await page.locator('#kb-panel-1 .ins').scrollIntoViewIfNeeded();
  const afterKey = await page.evaluate(() => {
    const active = document.querySelector('#kb-panel-1');
    const inactive = document.querySelector('#kb-panel-0');
    const ins = active.querySelector('.ins');
    const r = ins.getBoundingClientRect();
    const hitPanel = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('[role="tabpanel"]')?.id ?? null;
    return {
      atFocus: window.__focusSnap,
      selected: document.querySelector('#kb-tab-1').getAttribute('aria-selected'),
      status: document.querySelector('[data-deck-status]').textContent,
      activePointerEvents: getComputedStyle(active).pointerEvents,
      inactivePointerEvents: getComputedStyle(inactive).pointerEvents,
      activeVisibility: getComputedStyle(active).visibility,
      inactiveVisibility: getComputedStyle(inactive).visibility,
      hitPanel,
      insCenter: [r.left + 40, r.top + r.height / 2],
    };
  });
  await page.mouse.dblclick(afterKey.insCenter[0], afterKey.insCenter[1]);
  const selection = await page.evaluate(() => {
    const sel = window.getSelection();
    const el = sel?.anchorNode?.nodeType === 1 ? sel.anchorNode : sel?.anchorNode?.parentElement;
    return {
      text: sel?.toString().trim() ?? '',
      panelId: el?.closest?.('[role="tabpanel"]')?.id ?? null,
    };
  });
  await page.click('[data-nav-link][href="#mission"]');
  const anchor = await page.evaluate(() => ({ hash: location.hash, tag: document.activeElement?.tagName }));
  await page.close();
  if (
    info.deckRole !== 'region' ||
    info.deckRoledescription !== 'carousel' ||
    !info.deckLabel ||
    !axCarousel ||
    !axCarousel.name?.value
  ) {
    return `missing APG carousel semantics on [data-deck]: dom=${JSON.stringify({ role: info.deckRole, roledescription: info.deckRoledescription, label: info.deckLabel })}, ax=${JSON.stringify(axCarousel ? { role: axCarousel.role?.value, name: axCarousel.name?.value } : null)}`;
  }
  if (info.panelRole !== 'tabpanel' || info.panelRoledescription !== null || info.role !== 'tablist' || info.tabRole !== 'tab') {
    return `bad KineBench roles: ${JSON.stringify(info)}`;
  }
  if (!altIgnored) return 'Alt+ArrowRight switched KineBench tab instead of ignoring modifier shortcut';
  if (info.tabLabel !== info.firstId) return `tab aria-label ${JSON.stringify(info.tabLabel)} should match task id ${JSON.stringify(info.firstId)}`;
  if (info.tabH < 24 || info.scrollW < 24) return `target below 24px: tabH=${info.tabH}, scrollW=${info.scrollW}`;
  if (info.navHidden !== 'true') return 'Nav Lockup SVG missing aria-hidden="true"';
  if (info.toggleReducedDisplay !== 'none') return `deck toggle stayed visible under reduced motion: ${info.toggleReducedDisplay}`;
  if (
    !afterKey.atFocus ||
    afterKey.atFocus.ariaSelected !== 'true' ||
    afterKey.atFocus.tabindex !== '0' ||
    afterKey.atFocus.panelHidden !== 'false'
  ) {
    return `ARIA state not updated before focus: ${JSON.stringify(afterKey.atFocus)}`;
  }
  if (afterKey.selected !== 'true' || !afterKey.status) return `keyboard tab switch failed: ${JSON.stringify(afterKey)}`;
  if (
    afterKey.activePointerEvents !== 'auto' ||
    afterKey.inactivePointerEvents !== 'none' ||
    afterKey.activeVisibility !== 'visible' ||
    afterKey.inactiveVisibility !== 'hidden' ||
    afterKey.hitPanel !== 'kb-panel-1'
  ) {
    return `card hit-testing/visibility wrong: ${JSON.stringify(afterKey)}`;
  }
  if (!selection.text || selection.panelId !== 'kb-panel-1') {
    return `text selection on tab 1 hit wrong panel: ${JSON.stringify(selection)}`;
  }
  if (anchor.hash !== '#mission' || anchor.tag !== 'H2') return `anchor nav failed: ${JSON.stringify(anchor)}`;

  // Normal motion: accessible pause/play toggle button (>= 44px target, first focusable in deck) pauses and resumes rotation.
  const deckPage = await open();
  await ready(deckPage);
  // Before scrolling the deck into view, .deck.waiting holds the selected tick at t=0 (scaleX(0)) in non-paused state:
  // verify WCAG 1.4.11 >= 3.2:1 contrast AND immediate visual distinction between selected and unselected ticks at t=0.
  const waitingTickStyles = await deckPage.evaluate(() => {
    const deck = document.querySelector('[data-deck]');
    const sel = document.querySelector('#kb-tab-0 span');
    const unsel = document.querySelector('#kb-tab-1 span');
    return {
      deckBg: getComputedStyle(deck).backgroundColor,
      selBg: getComputedStyle(sel).backgroundColor,
      unselBg: getComputedStyle(unsel).backgroundColor,
      selH: sel.getBoundingClientRect().height,
      unselH: unsel.getBoundingClientRect().height,
    };
  });
  const deckBgRgb = parseCssRgb(waitingTickStyles.deckBg);
  const selWaitRgb = compositeRgb(parseCssRgb(waitingTickStyles.selBg), deckBgRgb);
  const unselWaitRgb = compositeRgb(parseCssRgb(waitingTickStyles.unselBg), deckBgRgb);
  const unselWaitRatio = contrastRatio(unselWaitRgb, deckBgRgb);
  const selWaitRatio = contrastRatio(selWaitRgb, deckBgRgb);
  if (unselWaitRatio < 3.2 || selWaitRatio < 3.2) {
    return `KineBench tick contrast below 3.2:1 at t=0: unselected=${unselWaitRatio.toFixed(2)}:1, selected=${selWaitRatio.toFixed(2)}:1 (${JSON.stringify(waitingTickStyles)})`;
  }
  if (waitingTickStyles.selH <= waitingTickStyles.unselH && selWaitRgb.every((v, i) => Math.abs(v - unselWaitRgb[i]) <= 8)) {
    return `selected KineBench tick indistinguishable from unselected at t=0: ${JSON.stringify(waitingTickStyles)}`;
  }
  await settleDeck(deckPage);
  const toggleInfo = await deckPage.evaluate(() => {
    const deck = document.querySelector('[data-deck]');
    const firstFocusable = deck.querySelector('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    const toggle = deck.querySelector('[data-deck-toggle]');
    if (!toggle) return null;
    const r = toggle.getBoundingClientRect();
    return {
      isFirst: firstFocusable === toggle,
      w: r.width,
      h: r.height,
      hasPressed: toggle.hasAttribute('aria-pressed'),
      label: toggle.getAttribute('aria-label'),
      text: toggle.textContent?.trim(),
    };
  });
  const initialDiag = await deckDiag(deckPage);
  if (!toggleInfo) return `missing [data-deck-toggle] pause/play control (${JSON.stringify(initialDiag)})`;
  if (!toggleInfo.isFirst) return `deck toggle is not the first focusable element inside [data-deck] (${JSON.stringify(initialDiag)})`;
  if (toggleInfo.w < 44 || toggleInfo.h < 44) {
    return `deck toggle target below 44px: ${Math.round(toggleInfo.w)}x${Math.round(toggleInfo.h)} (${JSON.stringify(initialDiag)})`;
  }
  if (toggleInfo.hasPressed || toggleInfo.label !== 'Pause task rotation' || toggleInfo.text !== 'Pause') {
    return `bad initial deck toggle attributes: ${JSON.stringify({ toggleInfo, diag: initialDiag })}`;
  }
  await deckPage.click('[data-deck-toggle]');
  const pausedIdx = await activeTabIndex(deckPage);
  const pausedDwell = await currentDwell(deckPage);
  const pausedState = await deckDiag(deckPage);
  await deckPage.waitForTimeout(pausedDwell + 600);
  const afterHoldIdx = await activeTabIndex(deckPage);
  const afterHoldDiag = await deckDiag(deckPage);
  if (pausedState.label !== 'Play task rotation' || pausedState.text !== 'Play' || !pausedState.paused || afterHoldIdx !== pausedIdx) {
    return `deck did not stay paused across dwell (before=${JSON.stringify(pausedState)}, after=${JSON.stringify(afterHoldDiag)}, idx ${pausedIdx} -> ${afterHoldIdx})`;
  }
  await deckPage.click('[data-deck-toggle]');
  const resumedState = await deckDiag(deckPage);
  if (resumedState.label !== 'Pause task rotation' || resumedState.text !== 'Pause' || resumedState.paused) {
    return `second toggle click did not clear pause state: ${JSON.stringify(resumedState)}`;
  }
  if (resumedState.waiting) {
    if (!resumedState.inView) {
      return `deck held off-screen before resume wait (screen hold active): ${JSON.stringify(resumedState)}`;
    }
    return `deck still waiting before resume wait: ${JSON.stringify(resumedState)}`;
  }
  const advanced = await deckPage
    .waitForFunction(
      (prev) => [...document.querySelectorAll('#kinebench [data-tick]')].findIndex((b) => b.getAttribute('aria-selected') === 'true') !== prev,
      pausedIdx,
      { polling: 100, timeout: pausedDwell + 1500 },
    )
    .then(() => true, () => false);
  if (!advanced) {
    const afterAdvanceDiag = await deckDiag(deckPage);
    if (!afterAdvanceDiag.inView && afterAdvanceDiag.waiting) {
      return `deck drifted off-screen during resume wait (screen hold active): before=${JSON.stringify(resumedState)}, after=${JSON.stringify(afterAdvanceDiag)}`;
    }
    return `deck did not resume after second toggle click: before=${JSON.stringify(resumedState)}, after=${JSON.stringify(afterAdvanceDiag)}, advanced=${advanced}`;
  }

  // APG Carousel Pattern: Tabbing onto the toggle pauses stickily; Shift+Tab off it must NOT resume rotation;
  // Tabbing back and activating via Space resumes rotation.
  await deckPage.mouse.move(0, 0);
  await settleDeck(deckPage);
  await deckPage.evaluate(() => {
    const deck = document.querySelector('[data-deck]');
    const prev = document.createElement('button');
    prev.type = 'button';
    prev.dataset.testBeforeDeck = '';
    prev.textContent = 'Before deck';
    prev.style.cssText = 'display:block;width:1px;height:1px;padding:0;border:0;margin:0;opacity:0;';
    deck.before(prev);
    prev.focus({ preventScroll: true });
  });
  await deckPage.keyboard.press('Tab');
  const onToggle = await deckPage.evaluate(() => {
    const toggle = document.querySelector('[data-deck-toggle]');
    return {
      isActive: document.activeElement === toggle,
      focusVisible: toggle?.matches(':focus-visible') ?? false,
    };
  });
  const onToggleDiag = await deckDiag(deckPage);
  if (
    !onToggle.isActive ||
    !onToggle.focusVisible ||
    onToggleDiag.label !== 'Play task rotation' ||
    onToggleDiag.text !== 'Play' ||
    !onToggleDiag.paused ||
    !onToggleDiag.waiting
  ) {
    return `Tab onto deck toggle did not pause rotation stickily: ${JSON.stringify({ onToggle, diag: onToggleDiag })}`;
  }
  const idxBeforeShiftTab = await activeTabIndex(deckPage);
  const dwellBeforeShiftTab = await currentDwell(deckPage);
  await deckPage.keyboard.press('Shift+Tab');
  const leftDeck = await deckPage.evaluate(() => {
    const prev = document.querySelector('[data-test-before-deck]');
    const deck = document.querySelector('[data-deck]');
    return document.activeElement === prev && !deck.contains(document.activeElement);
  });
  const afterShiftTabImmediate = await deckDiag(deckPage);
  if (
    !leftDeck ||
    !afterShiftTabImmediate.inView ||
    !afterShiftTabImmediate.paused ||
    !afterShiftTabImmediate.waiting ||
    afterShiftTabImmediate.label !== 'Play task rotation'
  ) {
    return `Shift+Tab off deck toggle released pause: ${JSON.stringify({ leftDeck, diag: afterShiftTabImmediate })}`;
  }
  await deckPage.waitForTimeout(dwellBeforeShiftTab + 1000);
  const idxAfterShiftTab = await activeTabIndex(deckPage);
  const afterShiftTabWait = await deckDiag(deckPage);
  if (
    idxAfterShiftTab !== idxBeforeShiftTab ||
    !afterShiftTabWait.inView ||
    !afterShiftTabWait.paused ||
    !afterShiftTabWait.waiting ||
    afterShiftTabWait.label !== 'Play task rotation'
  ) {
    return `Shift+Tab off deck toggle resumed rotation: idx ${idxBeforeShiftTab} -> ${idxAfterShiftTab}, diag=${JSON.stringify(afterShiftTabWait)}`;
  }
  await deckPage.keyboard.press('Tab');
  const backOnToggle = await deckPage.evaluate(() => {
    const toggle = document.querySelector('[data-deck-toggle]');
    return {
      isActive: document.activeElement === toggle,
      focusVisible: toggle?.matches(':focus-visible') ?? false,
    };
  });
  await deckPage.keyboard.press('Space');
  const afterSpaceDiag = await deckDiag(deckPage);
  if (!backOnToggle.isActive || !backOnToggle.focusVisible) {
    return `Tab back did not refocus deck toggle: ${JSON.stringify({ backOnToggle, diag: afterSpaceDiag })}`;
  }
  if (afterSpaceDiag.label !== 'Pause task rotation' || afterSpaceDiag.text !== 'Pause' || afterSpaceDiag.paused) {
    return `Space on deck toggle did not resume rotation: ${JSON.stringify(afterSpaceDiag)}`;
  }
  if (afterSpaceDiag.waiting) {
    if (!afterSpaceDiag.inView) {
      return `deck held off-screen before Space resume wait (screen hold active): ${JSON.stringify(afterSpaceDiag)}`;
    }
    return `deck stayed waiting after Space on deck toggle: ${JSON.stringify(afterSpaceDiag)}`;
  }
  const advancedAfterSpace = await deckPage
    .waitForFunction(
      (prev) => [...document.querySelectorAll('#kinebench [data-tick]')].findIndex((b) => b.getAttribute('aria-selected') === 'true') !== prev,
      idxBeforeShiftTab,
      { polling: 100, timeout: dwellBeforeShiftTab + 1500 },
    )
    .then(() => true, () => false);
  await deckPage.evaluate(() => document.querySelector('[data-test-before-deck]')?.remove());
  if (!advancedAfterSpace) {
    const finalSpaceDiag = await deckDiag(deckPage);
    if (!finalSpaceDiag.inView && finalSpaceDiag.waiting) {
      return `deck drifted off-screen during Space resume wait (screen hold active): before=${JSON.stringify(afterSpaceDiag)}, after=${JSON.stringify(finalSpaceDiag)}`;
    }
    return `deck did not advance after Tab + Space resume: before=${JSON.stringify(afterSpaceDiag)}, after=${JSON.stringify(finalSpaceDiag)}`;
  }

  // Keyboard selection pauses rotation and stays paused after focus leaves the deck (APG carousel pattern).
  await deckPage.locator('#kb-tab-0').focus();
  await deckPage.keyboard.press('ArrowRight');
  await deckPage.evaluate(() => document.querySelector('#kb-tab-1').blur());
  const stayedPausedAfterBlur = await deckDiag(deckPage);
  // Longer tasks like sort-two scale dwell above the 4.2 s base so they remain readable.
  await deckPage.click('[data-tick][aria-label="sort-two"]');
  const sortTwoDwell = await currentDwell(deckPage);
  const sortTwoDiag = await deckDiag(deckPage);
  // Sample rendered pixels of an unselected tab and paused-at-t=0 selected (sort-two) tick against .deck background.
  const tickCoords = await deckPage.evaluate(() => {
    const deckR = document.querySelector('[data-deck]').getBoundingClientRect();
    const selR = document.querySelector('[data-tick][aria-label="sort-two"] span').getBoundingClientRect();
    const unselR = document.querySelector('[data-tick][aria-selected="false"] span').getBoundingClientRect();
    return {
      bg: [Math.round(deckR.left + 12), Math.round(selR.top - 10)],
      sel: [Math.round(selR.left + selR.width / 2), Math.round(selR.top + selR.height / 2)],
      unsel: [Math.round(unselR.left + unselR.width / 2), Math.round(unselR.top + unselR.height / 2)],
      selH: selR.height,
      unselH: unselR.height,
    };
  });
  const bgPx = await pixel(deckPage, tickCoords.bg[0], tickCoords.bg[1]);
  const selPx = await pixel(deckPage, tickCoords.sel[0], tickCoords.sel[1]);
  const unselPx = await pixel(deckPage, tickCoords.unsel[0], tickCoords.unsel[1]);
  const unselPxRatio = contrastRatio(unselPx, bgPx);
  const selPxRatio = contrastRatio(selPx, bgPx);
  await deckPage.close();
  if (unselPxRatio < 3.2 || selPxRatio < 3.2) {
    return `rendered KineBench tick pixel contrast below 3.2:1: bg=${JSON.stringify(bgPx)}, unsel=${JSON.stringify(unselPx)} (${unselPxRatio.toFixed(2)}:1), sel=${JSON.stringify(selPx)} (${selPxRatio.toFixed(2)}:1)`;
  }
  if (tickCoords.selH <= tickCoords.unselH || selPx.every((v, i) => Math.abs(v - unselPx[i]) <= 8)) {
    return `selected KineBench tick paused at t=0 not visually distinct from unselected: coords=${JSON.stringify(tickCoords)}, unsel=${JSON.stringify(unselPx)}, sel=${JSON.stringify(selPx)}`;
  }
  if (stayedPausedAfterBlur.label !== 'Play task rotation' || !stayedPausedAfterBlur.waiting || !stayedPausedAfterBlur.paused) {
    return `deck resumed on focusout after keyboard selection: ${JSON.stringify(stayedPausedAfterBlur)}`;
  }
  if (sortTwoDwell < 8000) return `sort-two dwell not scaled for reading length (${sortTwoDwell} ms, diag=${JSON.stringify(sortTwoDiag)})`;

  // Touch emulation: tapping a tab pauses auto-advance past its full dwell (WCAG 2.2.2).
  const touchPage = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await ready(touchPage);
  await settleDeck(touchPage);
  await touchPage.locator('#kb-tab-1').tap();
  const tapDwell = await currentDwell(touchPage);
  const tapBefore = await touchPage.evaluate(() => ({
    selected: document.querySelector('#kb-tab-1').getAttribute('aria-selected'),
    panelHidden: document.querySelector('#kb-panel-1').getAttribute('aria-hidden'),
    label: document.querySelector('[data-deck-toggle]')?.getAttribute('aria-label'),
  }));
  const tapBeforeDiag = await deckDiag(touchPage);
  await touchPage.waitForTimeout(tapDwell + 600);
  const tapAfter = await touchPage.evaluate(() => ({
    selected: document.querySelector('#kb-tab-1').getAttribute('aria-selected'),
    panelHidden: document.querySelector('#kb-panel-1').getAttribute('aria-hidden'),
  }));
  const tapAfterDiag = await deckDiag(touchPage);
  await touchPage.close();
  if (
    tapBefore.selected !== 'true' ||
    tapBefore.panelHidden !== 'false' ||
    tapBefore.label !== 'Play task rotation' ||
    tapAfter.selected !== 'true' ||
    tapAfter.panelHidden !== 'false'
  ) {
    return `touch tap did not hold selected card past dwell: before=${JSON.stringify({ ...tapBefore, ...tapBeforeDiag })}, after=${JSON.stringify({ ...tapAfter, ...tapAfterDiag })}`;
  }
});

await check('motion-pause', async () => {
  const page = await open({ reducedMotion: 'no-preference' });
  await ready(page);
  const btn = page.locator('[data-motion-toggle]');
  await btn.click();
  await page.waitForFunction(
    () =>
      document.documentElement.classList.contains('motion-paused') &&
      window.tkStage?.reducedMotion === true &&
      window.tkStage.frames <= 0 &&
      !window.tkStage.running,
    null,
    { polling: 200, timeout: 15000 },
  );
  const pausedState = await page.evaluate(() => ({
    pressed: document.querySelector('[data-motion-toggle]')?.getAttribute('aria-pressed'),
    stageReduced: window.tkStage.reducedMotion,
    frame: window.tkStage.renderer.info.render.frame,
  }));
  await page.waitForTimeout(1000);
  const frameAfter = await page.evaluate(() => window.tkStage.renderer.info.render.frame);
  await btn.click();
  await page.waitForFunction(
    () => !document.documentElement.classList.contains('motion-paused') && window.tkStage?.reducedMotion === false && window.tkStage.running,
    null,
    { polling: 200, timeout: 15000 },
  );
  await page.close();
  if (pausedState.pressed !== 'true' || !pausedState.stageReduced || frameAfter !== pausedState.frame) {
    return `in-page Pause motion control did not idle stage: ${JSON.stringify({ pausedState, frameAfter })}`;
  }
});

await check(
  'reveal-fallback',
  async () => {
    // 1. JS enabled, module script blocked: all [data-reveal] sections stay visible (opacity: 1).
    const blocked = await open();
    await blocked.route('**/_astro/*.js', (route) => route.abort('failed'));
    await blocked.goto(url, { waitUntil: 'load' });
    const hiddenBlocked = await blocked.evaluate(() =>
      [...document.querySelectorAll('[data-reveal]')].filter((el) => getComputedStyle(el).opacity !== '1').length,
    );
    await blocked.close();
    if (hiddenBlocked > 0) return `blocked module JS left ${hiddenBlocked} [data-reveal] element(s) hidden`;

    // 2. Print media, landmark containment, 320px footer reflow, and <=960px mobile nav disclosure.
    const page = await open({ viewport: { width: 320, height: 568 }, reducedMotion: 'reduce' });
    await page.goto(url, { waitUntil: 'load' });
    const layout = await page.evaluate(() => ({
      closeInMain: Boolean(document.querySelector('main [data-close]')),
      skipHref: document.querySelector('a.skip')?.getAttribute('href') ?? null,
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      menuDisplay: getComputedStyle(document.querySelector('[data-nav-toggle]')).display,
    }));
    await page.click('[data-nav-toggle]');
    const navOpened = await page.evaluate(() => ({
      expanded: document.querySelector('[data-nav-toggle]')?.getAttribute('aria-expanded'),
      navVisible: getComputedStyle(document.querySelector('[data-nav-panel]')).display !== 'none',
    }));
    await page.emulateMedia({ media: 'print' });
    const hiddenPrint = await page.evaluate(() =>
      [...document.querySelectorAll('[data-reveal]')].filter((el) => getComputedStyle(el).opacity !== '1').length,
    );
    await page.close();
    if (!layout.closeInMain || layout.skipHref !== '#main') return `bad landmarks/skip link: ${JSON.stringify(layout)}`;
    if (layout.overflowX > 1) return `320px viewport overflowed horizontally by ${layout.overflowX}px`;
    if (layout.menuDisplay === 'none' || navOpened.expanded !== 'true' || !navOpened.navVisible) {
      return `mobile nav disclosure failed: ${JSON.stringify({ layout, navOpened })}`;
    }
    if (hiddenPrint > 0) return `print media left ${hiddenPrint} [data-reveal] element(s) hidden`;
  },
  { ignoreProblems: /_astro\/.*\.js|Failed to load resource/i },
);

await check('paper-reader', async () => {
  // A paper opens from the research list and draws from the papers repository on GitHub: the first page is drawn,
  // its text is selectable, and pages far from the view give their canvases back.
  const page = await open();
  await page.goto(new URL('/research', url).href, { waitUntil: 'load' });
  const href = await page.getAttribute('#multi-agent li:first-child .paper', 'href');
  if (href !== '/research/p01-blind-councils') return `the first paper links to ${href}`;
  await page.click('#multi-agent li:first-child .paper');
  await page.waitForURL(/\/research\/p01-blind-councils$/);
  await page.waitForSelector('#page-1.drawn .textLayer span', { timeout: 60000 });
  const first = await page.evaluate(() => ({
    pages: document.querySelectorAll('.page').length,
    status: document.querySelector('[data-status]').hidden,
    text: document.querySelector('#page-1 .textLayer').textContent.length,
    canvas: document.querySelector('#page-1 canvas').width,
  }));
  if (first.pages < 2 || !first.status || first.text < 200 || first.canvas < 800) return `first page: ${JSON.stringify(first)}`;
  await page.evaluate(async () => {
    for (let y = 0; y < document.body.scrollHeight; y += 700) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 100));
    }
  });
  await page.waitForTimeout(1000);
  const end = await page.evaluate(() => ({
    canvases: document.querySelectorAll('.page canvas').length,
    counter: document.querySelector('[data-counter]').textContent,
  }));
  if (first.pages > 10 && end.canvases > 8) return `${end.canvases} canvases held at the end of ${first.pages} pages`;
  if (!end.counter.endsWith(`/ ${String(first.pages).padStart(2, '0')}`)) return `counter reads ${end.counter}`;
});

if (only) {
  const unknown = only.filter((n) => !registeredChecks.has(n));
  if (unknown.length || ranChecks.size === 0) {
    failed++;
    console.log(`FAIL ONLY: matched ${ranChecks.size} check(s); unknown=${JSON.stringify(unknown)}`);
  }
}

await browser.close();
process.exit(failed ? 1 : 0);
