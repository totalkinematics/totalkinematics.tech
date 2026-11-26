import Lenis from 'lenis';
import { gsap } from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import { HOLD, runRate } from './pace';
import type { Stage } from './stage';

gsap.registerPlugin(ScrollTrigger);

const root = document.documentElement;
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const $ = <T extends Element = HTMLElement>(s: string, el: ParentNode = document) => el.querySelector<T>(s);
const $$ = <T extends Element = HTMLElement>(s: string, el: ParentNode = document) => [...el.querySelectorAll<T>(s)];

const lenis = reduced ? null : new Lenis({ lerp: 0.11, wheelMultiplier: 0.9 });
if (lenis) {
  lenis.on('scroll', ScrollTrigger.update);
  gsap.ticker.add((t) => lenis.raf(t * 1000));
  gsap.ticker.lagSmoothing(0);
}

for (const a of $$<HTMLAnchorElement>('a[href^="#"]')) {
  a.addEventListener('click', (e) => {
    const target = $(a.getAttribute('href')!);
    if (!target) return;
    e.preventDefault();
    if (lenis) lenis.scrollTo(target, { duration: 1.6 });
    else target.scrollIntoView();
    if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
  });
}

ScrollTrigger.create({
  start: 80,
  end: 'max',
  onToggle: (self) => root.classList.toggle('scrolled', self.isActive),
});

for (const link of $$<HTMLAnchorElement>('[data-nav-link]')) {
  const section = $(link.getAttribute('href')!);
  if (!section) continue;
  ScrollTrigger.create({
    trigger: section,
    start: 'top 50%',
    end: 'bottom 50%',
    onToggle: (self) => link.classList.toggle('active', self.isActive),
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

for (const el of $$('[data-count]')) {
  const target = el.dataset.count!;
  const decimals = target.includes('.') ? target.split('.')[1].length : 0;
  const state = { v: 0 };
  el.textContent = (0).toFixed(decimals);
  ScrollTrigger.create({
    trigger: el,
    start: 'top 90%',
    once: true,
    onEnter: () =>
      gsap.to(state, {
        v: Number(target),
        duration: reduced ? 0 : 1.8,
        ease: 'expo.out',
        onUpdate: () => (el.textContent = state.v.toFixed(decimals)),
      }),
  });
}

const marks = $$<SVGPathElement>('[data-close] .mark path');
if (marks.length) {
  gsap.fromTo(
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

/** The console shows the rows the run has reached. Returns the function that moves it to a time in the run. */
function setupConsole() {
  const el = $('[data-console]');
  if (!el) return null;
  const rows = $$('.row', el).map((row) => ({ row, t0: Number(row.dataset.t0), t1: Number(row.dataset.t1) }));
  const clock = $('[data-console-clock]', el);
  return (time: number) => {
    for (const { row, t0, t1 } of rows) {
      row.classList.toggle('shown', time >= t0);
      row.classList.toggle('pending', time < t1);
    }
    if (clock) clock.textContent = `t+${time.toFixed(1).padStart(4, '0')} s`;
  };
}
const showRun = setupConsole();

/** Without the stage, the console plays the run on its own clock. */
function playConsoleAlone() {
  const section = $('[data-run]');
  if (!section || !showRun) return;
  const duration = Number(section.dataset.run);
  if (reduced) return showRun(duration);
  const rate = runRate(duration);
  let time = 0;
  let last = 0;
  let playing = false;
  const step = (now: number) => {
    if (!playing) return;
    time += ((now - last) / 1000) * rate;
    last = now;
    if (time > duration + HOLD * rate) time = 0;
    showRun(Math.min(time, duration));
    requestAnimationFrame(step);
  };
  ScrollTrigger.create({
    trigger: section,
    start: 'top 70%',
    end: 'bottom 30%',
    onToggle: (self) => {
      playing = self.isActive;
      last = performance.now();
      if (playing) requestAnimationFrame(step);
    },
  });
}

function setupDeck() {
  const deck = $('[data-deck]');
  if (!deck) return;
  const cards = $$('[data-card]', deck);
  const ticks = $$<HTMLButtonElement>('[data-tick]', deck);
  const DWELL = 4200;
  let index = 0;
  let timer = 0;

  const show = (next: number) => {
    index = (next + cards.length) % cards.length;
    cards.forEach((c, i) => c.setAttribute('aria-hidden', String(i !== index)));
    ticks.forEach((t, i) => {
      t.setAttribute('aria-current', String(i === index));
      t.classList.toggle('done', i < index);
    });
    window.clearTimeout(timer);
    if (!reduced) timer = window.setTimeout(() => show(index + 1), DWELL);
  };

  ticks.forEach((t, i) => t.addEventListener('click', () => show(i)));
  deck.style.setProperty('--dwell', `${DWELL}ms`);
  ScrollTrigger.create({
    trigger: deck,
    start: 'top 80%',
    end: 'bottom 20%',
    onToggle: (self) => (self.isActive ? show(index) : window.clearTimeout(timer)),
  });
}
setupDeck();

function webglAvailable() {
  try {
    return !!document.createElement('canvas').getContext('webgl2');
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
  let stage: Stage;
  try {
    const { Stage } = await import('./stage');
    stage = new Stage(canvas);
    await stage.load('tk1', (share) => {
      if (pct) pct.textContent = `${Math.round(share * 100)}%`;
      if (fill) fill.style.transform = `scaleX(${share})`;
    });
  } catch (error) {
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

  const chapterEls = $$('[data-chapter]');
  const activate = (el: HTMLElement | null) => {
    for (const c of chapterEls) {
      c.classList.toggle('active', c === el);
      const layer = $('.callouts', c);
      if (layer) layer.hidden = c !== el;
    }
    stage.setHighlight(el ? el.dataset.group! : null);
    stage.setCallouts(el ? $$('.callout', el).map((node) => ({ link: node.dataset.link!, el: node })) : []);
    if (el) stage.setShot(el.dataset.shot!);
  };

  const scene = (shot: string) => {
    activate(null);
    stage.setShot(shot);
  };

  ScrollTrigger.create({ trigger: '.hero', start: 'top top', end: 'bottom top', onEnterBack: () => scene('hero') });
  for (const el of chapterEls) {
    ScrollTrigger.create({
      trigger: el,
      start: 'top 55%',
      end: 'bottom 55%',
      onToggle: (self) => self.isActive && activate(el),
    });
  }
  ScrollTrigger.create({
    trigger: '.chapters',
    start: 'top 55%',
    end: 'bottom 55%',
    onLeave: () => activate(null),
    onLeaveBack: () => scene('hero'),
  });

  // The recorded run takes the stage while its screen is in view, and the console follows the stage's clock.
  const runEl = $('[data-run]');
  if (runEl && showRun) {
    stage.onRun = (time) => showRun(Math.min(time, stage.runDuration ?? time));
    stage.loadRun().catch((error) => {
      console.error(error);
      playConsoleAlone();
    });
    // It follows the chapters at their line, and holds the stage until the solid section after it covers the canvas.
    ScrollTrigger.create({
      trigger: runEl,
      start: 'top 55%',
      end: 'bottom top',
      onToggle: (self) => self.isActive && scene(runEl.dataset.shot!),
    });
  }

  // The other designs load when the reader gets near them, and take the stage while their screen is in view.
  const nearby = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        nearby.unobserve(e.target);
        stage.load((e.target as HTMLElement).dataset.design!).catch(console.error);
      }
    },
    { rootMargin: '200% 0px' },
  );
  // A design hands over to the next at one line. Next to a solid section it holds the stage for as long as any of
  // its screen shows, so the canvas never appears with another model on it.
  const isDesign = (el: Element | null) => el?.hasAttribute('data-design') ?? false;
  for (const el of $$('[data-design]')) {
    nearby.observe(el);
    ScrollTrigger.create({
      trigger: el,
      start: isDesign(el.previousElementSibling) ? 'top 70%' : 'top bottom',
      end: isDesign(el.nextElementSibling) ? 'bottom 70%' : 'bottom top',
      onToggle: (self) => self.isActive && scene(el.dataset.shot!),
    });
  }

  stage.start();
  ScrollTrigger.refresh();
  // scripts/shots.mjs reaches the stage here, to jump the recorded run to a moment worth a picture.
  Object.assign(window, { tkStage: stage });
}

void setupStage();

window.addEventListener('load', () => ScrollTrigger.refresh());
