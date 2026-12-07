// Checks of the page's behaviour that screenshots do not show, against a running server:
//   node scripts/checks.mjs [url]   (CHROMIUM as for shots.mjs; ONLY=name,name runs some)
// Each prints PASS or FAIL; the exit code is 1 if any failed. Serve the build with `npx wrangler dev --local`, which
// applies dist/_headers as Cloudflare does; `astro preview` sends no headers, so the header checks fail there.
import { chromium } from 'playwright';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import sharp from 'sharp';

const url = process.argv[2] ?? 'http://localhost:8787/';
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const only = process.env.ONLY?.split(',');
let failed = 0;

let checkPages = [];

async function check(name, body, { ignoreProblems = null } = {}) {
  if (only && !only.includes(name)) return;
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
    console.log(`FAIL ${name}: ${error.message.split('\n')[0]}`);
  } finally {
    for (const page of checkPages) {
      if (!page.isClosed()) await page.close().catch(() => {});
    }
    checkPages = [];
  }
}

/** A page that records errors and Content-Security-Policy violations. */
async function open(options = {}) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, ...options });
  page.problems = [];
  page.on('pageerror', (e) => page.problems.push(e.message));
  // The 404 page's own status is not a problem.
  page.on('console', (m) => m.type() === 'error' && !/status of 404/.test(m.text()) && page.problems.push(m.text()));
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
  // under heavy SwiftShader load a single frame can take several seconds.
  await page
    .waitForFunction((expected) => window.tkStage?.reducedMotion === expected, want, { polling: 250, timeout: 20000 })
    .catch(() => {});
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

/** A response's headers, asking with a given Host header. */
function head(path, host) {
  const target = new URL(path, url);
  const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(target, { method: 'GET', headers: host ? { host } : {} }, (res) => {
      res.resume();
      resolve(res.headers);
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
  'permissions-policy',
];

await check('headers', async () => {
  for (const path of ['/', '/no-such-page', '/tk1/model.json', '/tk1/model.bin.gz']) {
    const headers = await head(path);
    const missing = SECURITY.filter((h) => !headers[h]);
    if (missing.length) return `${path} has no ${missing.join(', ')}`;
    if (!/script-src[^;]*'sha256-/.test(headers['content-security-policy'])) return `${path}: script-src holds no hash`;
    const own = !new URL(url).hostname.endsWith('.workers.dev');
    if (own && headers['x-robots-tag']) return `${path} is marked ${headers['x-robots-tag']} on its own domain`;
    if (!own && headers['x-robots-tag'] !== 'noindex') return `${path} on the workers.dev copy is not marked noindex`;
  }
  // Only a local server answers for any host; against the live site, run this check on the workers.dev copy itself.
  if (!['localhost', '127.0.0.1'].includes(new URL(url).hostname)) return;
  const copy = await head('/', 'totalkinematics-tech.example.workers.dev');
  if (copy['x-robots-tag'] !== 'noindex') return 'the workers.dev copy is not marked noindex';
});

await check('csp', async () => {
  const page = await open();
  await ready(page);
  // Bring in every model and the recorded run, so each fetch and each shader runs under the policy.
  for (const selector of ['#intelligence', '#kinebench', '#hand1', '#glove1', '#dog1']) {
    await scrollTo(page, selector);
    await page.waitForTimeout(2500);
  }
  const loaded = await page.evaluate(() => [...window.tkStage.models.keys()].sort().join() + (window.tkStage.runDuration ? ',run' : ''));
  const ran = await page.evaluate(() => document.documentElement.classList.contains('js'));
  await page.goto(new URL('/no-such-page', url).href, { waitUntil: 'load' });
  const ran404 = await page.evaluate(() => document.documentElement.classList.contains('js'));
  await page.close();
  if (page.problems.length) return page.problems.slice(0, 3).join(' | ');
  if (!ran || !ran404) return 'the inline script did not run';
  if (loaded !== 'dog1,glove1,hand1,tk1,run') return `loaded only ${loaded}`;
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
  for (const selector of ['#kinebench', '#hand1', '#glove1', '#dog1']) {
    await scrollTo(page, selector);
    await page.waitForTimeout(2500);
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

await check('no-js-reduced', async () => {
  const page = await open({ viewport: { width: 1440, height: 900 }, javaScriptEnabled: false, reducedMotion: 'reduce' });
  await page.goto(url, { waitUntil: 'load' });
  const noJs = await page.evaluate(() => ({
    loader: getComputedStyle(document.querySelector('.loader')).display,
    drag: getComputedStyle(document.querySelector('.drag')).display,
    deckBar: getComputedStyle(document.querySelector('#kinebench .deck-bar')).display,
    ticks: getComputedStyle(document.querySelector('#kinebench .ticks')).display,
    live: getComputedStyle(document.querySelector('.quantum .orbit-live')).display,
    still: getComputedStyle(document.querySelector('.quantum .orbit-still')).display,
  }));
  const art = page.locator('.art.quantum');
  await art.scrollIntoViewIfNeeded();
  const s1 = await art.screenshot();
  await page.waitForTimeout(600);
  const s2 = await art.screenshot();
  await page.close();
  if (noJs.loader !== 'none' || noJs.drag !== 'none' || noJs.deckBar !== 'none' || noJs.ticks !== 'none') {
    return `no-js left inert controls visible: ${JSON.stringify(noJs)}`;
  }
  if (noJs.live !== 'none' || noJs.still === 'none' || !s1.equals(s2)) return 'Bloch sphere animated under no-js + reduced-motion';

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
  if (anims.row !== 'none' || anims.spin !== 'none' || anims.card !== '0s') return `reduced-motion left animations: ${JSON.stringify(anims)}`;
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
  const info = await page.evaluate(() => {
    const ticks = document.querySelector('#kinebench .ticks');
    const tab = ticks.querySelector('button');
    const firstId = document.querySelector('#kb-panel-0 .id')?.textContent?.trim();
    const scroll = document.querySelector('.hero .scroll');
    const navSvg = document.querySelector('[data-nav] .brand svg');
    const toggle = document.querySelector('[data-deck-toggle]');
    return {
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
  if (info.role !== 'tablist' || info.tabRole !== 'tab') return `bad KineBench roles: ${JSON.stringify(info)}`;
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
  await deckPage.click('#kb-tab-4');
  const sortTwoDwell = await currentDwell(deckPage);
  const sortTwoDiag = await deckDiag(deckPage);
  await deckPage.close();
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

await browser.close();
process.exit(failed ? 1 : 0);
