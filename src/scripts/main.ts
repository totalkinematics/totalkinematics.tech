import Lenis from 'lenis';
import { gsap } from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import { HOLD, runRate } from './pace';
import type { Stage } from './stage';

gsap.registerPlugin(ScrollTrigger);

const root = document.documentElement;
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';
const motion = window.matchMedia(REDUCED_MOTION);
// Updated from MediaQueryListEvent.matches without polling `motion.matches`:
// reading `.matches` on a listened MQL before BeginMainFrame swallows Blink's `change` event.
let osReduced = motion.matches;
let userPaused = false;
let reduced = osReduced || userPaused;
let activeStage: Stage | null = null;
const motionListeners = new Set<(on: boolean) => void>();

const pageAbort = new AbortController();
window.addEventListener('pagehide', (e) => {
  if (!e.persisted) {
    pageAbort.abort();
    try {
      activeStage?.dispose();
    } catch {
      // ignore teardown errors on unload
    }
    activeStage = null;
  }
});
const $ = <T extends Element = HTMLElement>(s: string, el: ParentNode = document) => el.querySelector<T>(s);
const $$ = <T extends Element = HTMLElement>(s: string, el: ParentNode = document) => [...el.querySelectorAll<T>(s)];
const byHash = (href: string | null) => {
  if (!href || !href.startsWith('#') || href.length < 2) return null;
  try {
    return document.getElementById(decodeURIComponent(href.slice(1)));
  } catch {
    return null;
  }
};

// Drawings animated in their own markup hold still too.
function syncSvgs() {
  $$<SVGSVGElement>('svg').forEach((svg) => {
    if (reduced) {
      svg.pauseAnimations();
      svg.setCurrentTime(0);
    } else {
      svg.unpauseAnimations();
    }
  });
}
syncSvgs();

// Lenis smooth scroll is destroyed on live reduced-motion or in-page pause, and recreated when motion resumes.
let lenis: Lenis | null = null;
const tickLenis = (t: number) => lenis?.raf(t * 1000);
function syncLenis() {
  if (reduced && lenis) {
    gsap.ticker.remove(tickLenis);
    lenis.destroy();
    lenis = null;
  } else if (!reduced && !lenis) {
    lenis = new Lenis({ lerp: 0.11, wheelMultiplier: 0.9 });
    lenis.on('scroll', ScrollTrigger.update);
    gsap.ticker.add(tickLenis);
    gsap.ticker.lagSmoothing(0);
  }
}
syncLenis();

const navHeader = $('[data-nav]');
const navToggle = $<HTMLButtonElement>('[data-nav-toggle]');
const closeNavMenu = () => {
  if (!navHeader || !navToggle) return;
  navHeader.classList.remove('nav-open');
  navToggle.setAttribute('aria-expanded', 'false');
};
if (navHeader && navToggle) {
  navToggle.addEventListener('click', () => {
    const open = navHeader.classList.toggle('nav-open');
    navToggle.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && navHeader.classList.contains('nav-open')) {
        closeNavMenu();
        navToggle.focus();
      }
    },
    { signal: pageAbort.signal },
  );
  document.addEventListener(
    'click',
    (e) => {
      if (navHeader.classList.contains('nav-open') && e.target instanceof Node && !navHeader.contains(e.target)) {
        closeNavMenu();
      }
    },
    { signal: pageAbort.signal },
  );
}

for (const a of $$<HTMLAnchorElement>('a[href^="#"]')) {
  a.addEventListener('click', (e) => {
    const href = a.getAttribute('href')!;
    const target = byHash(href);
    if (!target) return;
    e.preventDefault();
    closeNavMenu();
    if (window.location.hash !== href) history.pushState(null, '', href);
    if (lenis) lenis.scrollTo(target, reduced ? { immediate: true } : { duration: 1.6 });
    else target.scrollIntoView();
    const focusTarget = $<HTMLElement>('h1, h2, h3', target) ?? target;
    if (!focusTarget.hasAttribute('tabindex')) focusTarget.setAttribute('tabindex', '-1');
    focusTarget.focus({ preventScroll: true });
  });
}

ScrollTrigger.create({
  start: 80,
  end: 'max',
  onToggle: (self) => root.classList.toggle('scrolled', self.isActive),
});

for (const link of $$<HTMLAnchorElement>('[data-nav-link]')) {
  const section = byHash(link.getAttribute('href'));
  if (!section) continue;
  ScrollTrigger.create({
    trigger: section,
    start: 'top 50%',
    end: 'bottom 50%',
    onToggle: (self) => {
      link.classList.toggle('active', self.isActive);
      if (self.isActive) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    },
  });
}

const revealer = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      e.target.classList.add('in');
      revealer.unobserve(e.target);
    }
  },
  { rootMargin: '0px 0px -12% 0px' },
);
$$('[data-reveal]').forEach((el) => revealer.observe(el));
root.classList.add('reveal-ready');
document.addEventListener(
  'focusin',
  (e) => {
    const reveal = (e.target as Element | null)?.closest('[data-reveal]:not(.in)');
    if (reveal) {
      reveal.classList.add('in');
      revealer.unobserve(reveal);
    }
  },
  { signal: pageAbort.signal },
);

// With motion reduced or paused, the mark stands drawn (Close.astro).
const marks = $$<SVGPathElement>('[data-close] .mark path');
let markTween: gsap.core.Tween | null = null;
function syncMark() {
  if (reduced) {
    markTween?.scrollTrigger?.kill();
    markTween?.kill();
    markTween = null;
  } else if (marks.length && !markTween) {
    markTween = gsap.fromTo(
      marks,
      { '--draw': 1 },
      {
        '--draw': 0,
        ease: 'none',
        stagger: 0.15,
        scrollTrigger: { trigger: '[data-close] .mark', start: 'top 95%', end: 'max', scrub: 0.8 },
      },
    );
  }
}
syncMark();

/** The console shows the rows the run has reached. Returns the function that moves it to a time in the run. */
function setupConsole() {
  const el = $('[data-console]');
  if (!el) return null;
  root.classList.add('console-ready');
  const rows = $$('.row', el).map((row) => ({ row, t0: Number(row.dataset.t0), t1: Number(row.dataset.t1) }));
  const clock = $('[data-console-clock]', el);
  return (time: number) => {
    for (const { row, t0, t1 } of rows) {
      row.classList.toggle('shown', time >= t0);
      row.classList.toggle('pending', time < t1);
    }
    if (clock) {
      const next = `t+${time.toFixed(1).padStart(4, '0')} s`;
      if (clock.textContent !== next) clock.textContent = next;
    }
  };
}
const showRun = setupConsole();
const consoleLog = $('[data-console-log]');
const runSection = $('[data-run]');
let stopConsoleAlone: (() => void) | null = null;

// Until the run plays, the console stands where the run opens — or finished under reduced/paused motion, so it never snaps mid-scroll.
const syncConsole = () => {
  if (consoleLog) {
    if (reduced) {
      consoleLog.setAttribute('tabindex', '0');
      consoleLog.setAttribute('data-lenis-prevent', '');
    } else {
      consoleLog.removeAttribute('tabindex');
      consoleLog.removeAttribute('data-lenis-prevent');
      consoleLog.scrollTop = 0;
    }
  }
  if (!runSection || !showRun) return;
  if (reduced) showRun(Number(runSection.dataset.run));
  else if (!stopConsoleAlone) showRun(Number(runSection.dataset.from));
};
syncConsole();

function applyReduced() {
  reduced = osReduced || userPaused;
  root.classList.toggle('motion-paused', userPaused);
  syncSvgs();
  syncLenis();
  syncMark();
  syncConsole();
  activeStage?.setReducedMotion(userPaused);
  for (const fn of motionListeners) fn(reduced);
}

const motionToggle = $<HTMLButtonElement>('[data-motion-toggle]');
const syncMotionToggle = () => {
  if (!motionToggle) return;
  motionToggle.setAttribute('aria-pressed', String(userPaused));
  motionToggle.textContent = userPaused ? 'Resume motion' : 'Pause motion';
};
if (motionToggle) {
  syncMotionToggle();
  motionToggle.addEventListener('click', () => {
    userPaused = !userPaused;
    syncMotionToggle();
    applyReduced();
  });
}

motion.addEventListener(
  'change',
  (e) => {
    osReduced = e.matches;
    applyReduced();
  },
  { signal: pageAbort.signal },
);

/** Without the stage, the console plays the run on its own clock. */
function playConsoleAlone() {
  if (stopConsoleAlone) return;
  const section = $('[data-run]');
  if (!section || !showRun) return;
  const duration = Number(section.dataset.run);
  const from = Number(section.dataset.from);
  const rate = runRate(duration - from);
  let time = from;
  let last = 0;
  let active = false;
  let playing = false;
  let rafId = 0;
  const stop = () => {
    playing = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };
  const step = (now: number) => {
    rafId = 0;
    if (!playing || reduced) return;
    const dt = Math.min(Math.max((now - last) / 1000, 0), 0.1);
    time += dt * rate;
    last = now;
    if (time > duration + HOLD * rate) time = from;
    showRun(Math.min(time, duration));
    rafId = requestAnimationFrame(step);
  };
  const sync = () => {
    stop();
    if (reduced) {
      showRun(duration);
      return;
    }
    if (active) {
      playing = true;
      last = performance.now();
      rafId = requestAnimationFrame(step);
    } else {
      showRun(from);
    }
  };
  const trigger = ScrollTrigger.create({
    trigger: section,
    start: 'top 70%',
    end: 'bottom 30%',
    onToggle: (self) => {
      active = self.isActive;
      sync();
    },
  });
  motionListeners.add(sync);
  sync();
  stopConsoleAlone = () => {
    stop();
    motionListeners.delete(sync);
    trigger.kill();
    stopConsoleAlone = null;
  };
}

function setupDeck() {
  const deck = $('[data-deck]');
  if (!deck) return;
  root.classList.add('deck-ready');
  deck.setAttribute('aria-roledescription', 'carousel');
  const cards = $$('[data-card]', deck);
  const ticks = $$<HTMLButtonElement>('[data-tick]', deck);
  const toggle = $<HTMLButtonElement>('[data-deck-toggle]', deck);
  const toggleLabel = $('[data-deck-toggle-label]', deck);
  const status = $('[data-deck-status]', deck);
  // Apply APG Tabbed Carousel panel semantics once JS wires the tablist (keeping no-JS free of orphan tabpanels).
  cards.forEach((c, i) => {
    c.setAttribute('role', 'tabpanel');
    c.setAttribute('aria-labelledby', `kb-tab-${i}`);
    c.setAttribute('aria-hidden', String(i !== 0));
  });
  const DWELL = 4200;
  // Scale dwell time by card word count (~240 wpm -> 250 ms/word) so longer cards like sort-two can be read.
  const dwells = cards.map((c) => {
    const words = (c.textContent ?? '').trim().split(/\s+/).filter(Boolean).length;
    return Math.max(DWELL, words * 250);
  });
  let index = 0;
  let timer = 0;
  let left = dwells[0] ?? DWELL;
  let since = 0;
  // The deck waits while off screen, hidden in a background tab, hovered, reduced-motion, or paused by the reader.
  const waits = new Set<string>(['screen']);
  if (document.hidden) waits.add('hidden');
  if (reduced) waits.add('motion');

  const syncToggle = () => {
    const paused = waits.has('user');
    deck.classList.toggle('paused', paused);
    if (toggle) toggle.setAttribute('aria-label', paused ? 'Play task rotation' : 'Pause task rotation');
    if (toggleLabel) toggleLabel.textContent = paused ? 'Play' : 'Pause';
  };
  const go = () => {
    window.clearTimeout(timer);
    deck.classList.toggle('waiting', waits.size > 0);
    syncToggle();
    if (waits.size || reduced) return;
    since = performance.now();
    timer = window.setTimeout(() => {
      // Check a fresh MQL so a queued timer cannot advance before BeginMainFrame delivers `change` (without polling `motion.matches`).
      if (waits.size || reduced || window.matchMedia(REDUCED_MOTION).matches) return;
      show(index + 1);
    }, left);
  };
  const wait = (why: string, on: boolean) => {
    if (on === waits.has(why)) return;
    if (!waits.size) left = Math.max(0, left - (performance.now() - since));
    on ? waits.add(why) : waits.delete(why);
    go();
  };
  const show = (next: number, announce = false) => {
    index = (next + cards.length) % cards.length;
    const dwell = dwells[index] ?? DWELL;
    deck.style.setProperty('--dwell', `${dwell}ms`);
    cards.forEach((c, i) => c.setAttribute('aria-hidden', String(i !== index)));
    ticks.forEach((t, i) => {
      t.setAttribute('aria-selected', String(i === index));
      t.setAttribute('tabindex', i === index ? '0' : '-1');
      t.classList.toggle('done', i < index);
    });
    if (announce && status) {
      const card = cards[index];
      const id = card.querySelector('.id')?.textContent?.trim() ?? '';
      const ins = card.querySelector('.ins')?.textContent?.trim() ?? '';
      const check = card.querySelector('.check')?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
      status.textContent = check ? `${id}: ${ins} ${check}` : `${id}: ${ins}`;
    }
    left = dwell;
    go();
  };

  toggle?.addEventListener('click', () => {
    if (waits.has('user')) {
      // Explicitly resuming clears any hover hold from activating the toggle itself.
      waits.delete('user');
      waits.delete('pointer');
      go();
    } else {
      wait('user', true);
    }
  });

  ticks.forEach((t, i) => {
    t.addEventListener('click', () => {
      wait('user', true);
      if (i !== index) show(i, true);
    });
    t.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      let target: number | null = null;
      if (e.key === 'ArrowRight') target = (i + 1) % ticks.length;
      else if (e.key === 'ArrowLeft') target = (i - 1 + ticks.length) % ticks.length;
      else if (e.key === 'Home') target = 0;
      else if (e.key === 'End') target = ticks.length - 1;
      if (target === null) return;
      e.preventDefault();
      wait('user', true);
      // Update ARIA state before moving focus so assistive technology reads the new tab as selected on focus.
      show(target, true);
      ticks[target].focus();
    });
  });
  deck.style.setProperty('--dwell', `${dwells[0] ?? DWELL}ms`);
  deck.addEventListener('pointerenter', (e) => e.pointerType === 'mouse' && wait('pointer', true));
  deck.addEventListener('pointerleave', () => wait('pointer', false));
  // Keyboard focus entering any control in the deck pauses rotation until explicitly resumed via the toggle (APG Carousel Pattern).
  deck.addEventListener('focusin', (e) => {
    if (e.target instanceof Element && e.target.matches(':focus-visible')) wait('user', true);
  });
  document.addEventListener('visibilitychange', () => wait('hidden', document.hidden), { signal: pageAbort.signal });
  motionListeners.add((isReduced) => {
    if (!isReduced) left = dwells[index] ?? DWELL;
    wait('motion', isReduced);
  });
  ScrollTrigger.create({
    trigger: deck,
    start: 'top 80%',
    end: 'bottom 20%',
    onToggle: (self) => wait('screen', !self.isActive),
  });
}
setupDeck();

function webglAvailable() {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    // Let the test context go now rather than when it is collected: a page gets only so many.
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return !!gl;
  } catch {
    return false;
  }
}

async function setupStage() {
  const canvas = $<HTMLCanvasElement>('[data-stage-canvas]');
  if (!canvas || !webglAvailable()) {
    root.classList.add('no-webgl');
    playConsoleAlone();
    return;
  }
  const pct = $('[data-loader-pct]');
  const fill = $('[data-loader-fill]');
  let stage: Stage | undefined;
  try {
    const { Stage } = await import('./stage');
    stage = new Stage(canvas);
    activeStage = stage;
    if (userPaused) stage.setReducedMotion(true);
    await stage.load('tk1', (share) => {
      if (pct) pct.textContent = `${Math.round(share * 100)}%`;
      if (fill) fill.style.transform = `scaleX(${share})`;
    });
  } catch (error) {
    try {
      stage?.dispose();
    } catch {
      // ignore teardown errors during fallback
    }
    activeStage = null;
    if (pageAbort.signal.aborted) return;
    console.error(error);
    root.classList.add('no-webgl');
    playConsoleAlone();
    return;
  }
  const drag = $('[data-drag]');
  if (drag) stage.enableDrag(drag);
  root.classList.add('stage-ready');

  const visible = new Set<Element>();
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) e.isIntersecting ? visible.add(e.target) : visible.delete(e.target);
    stage.setVisible(visible.size > 0);
  });
  $$('[data-stage]').forEach((s) => io.observe(s));

  // The recorded run plays while its screen holds the stage, and the console follows the stage's clock.
  if (showRun) stage.onRun = (time) => showRun(Math.min(time, stage.runDuration ?? time));
  stage.onRunLoaded = () => stopConsoleAlone?.();

  // Each screen that shows the stage sets its shot. Two such screens side by side hand over at one line. Next to a
  // solid section, a screen holds the stage for as long as any of it shows, so the canvas never appears with another
  // model on it. The run's screen takes the stage as soon as any of it shows, and brings its shot in with the scroll.
  // The recorded run and the models other than the tk1 load when the reader gets near them.
  const screens = $$('[data-shot]');
  const isScreen = (el: Element | null) => el?.hasAttribute('data-shot') ?? false;
  const nearby = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        nearby.unobserve(e.target);
        const { model, run, from } = (e.target as HTMLElement).dataset;
        if (model) stage.load(model).catch(console.error);
        if (run)
          stage.loadRun(Number(from)).catch((error) => {
            console.error(error);
            playConsoleAlone();
          });
      }
    },
    { rootMargin: '200% 0px' },
  );
  const hasRun = (el: Element | null) => el?.hasAttribute('data-run') ?? false;
  for (const el of screens) {
    nearby.observe(el);
    const [before, after] = [el.previousElementSibling, el.nextElementSibling];
    ScrollTrigger.create({
      trigger: el,
      start: !isScreen(before) || hasRun(el) ? 'top bottom' : 'top 60%',
      end: !isScreen(after) ? 'bottom top' : hasRun(after) ? 'bottom bottom' : 'bottom 60%',
      onToggle: (self) => self.isActive && stage.setShot(el.dataset.shot!),
    });
    if (!hasRun(el)) continue;
    const arrive = (self: ScrollTrigger) => stage.arrive(self.progress);
    ScrollTrigger.create({ trigger: el, start: 'top bottom', end: 'top 25%', onUpdate: arrive, onRefresh: arrive });
  }

  stage.start();
  ScrollTrigger.refresh();
  // scripts/shots.mjs reaches the stage here, to jump the recorded run to a moment worth a picture.
  Object.assign(window, { tkStage: stage });
}

void setupStage();

window.addEventListener('load', () => ScrollTrigger.refresh());
