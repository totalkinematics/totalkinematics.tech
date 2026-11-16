import Lenis from 'lenis';
import { gsap } from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import type { Group, Stage } from './stage';

gsap.registerPlugin(ScrollTrigger);

const root = document.documentElement;
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const $ = <T extends Element = HTMLElement>(s: string, el: ParentNode = document) => el.querySelector<T>(s);
const $$ = <T extends Element = HTMLElement>(s: string, el: ParentNode = document) => [...el.querySelectorAll<T>(s)];
const wait = (ms: number) => new Promise((done) => setTimeout(done, reduced ? 0 : ms));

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

function setupConsole() {
  const el = $('[data-console]');
  if (!el) return;
  const rows = $$('.row', el);
  const clock = $('[data-console-clock]', el);
  let robotTime = 0;

  const play = async () => {
    for (const row of rows) {
      row.classList.add('shown');
      if (row.classList.contains('call')) {
        const ms = Number(row.dataset.ms) || 0;
        row.classList.add('pending');
        const span = reduced ? 1 : Math.min(250 + ms * 0.06, 900);
        const from = robotTime;
        robotTime += ms / 1000;
        const t0 = performance.now();
        await new Promise<void>((done) => {
          const step = () => {
            const k = Math.min((performance.now() - t0) / span, 1);
            if (clock) clock.textContent = `t+${(from + (robotTime - from) * k).toFixed(1).padStart(4, '0')} s`;
            if (k < 1) requestAnimationFrame(step);
            else done();
          };
          step();
        });
        row.classList.remove('pending');
      }
      await wait(row.classList.contains('user') ? 700 : 260);
    }
  };

  ScrollTrigger.create({ trigger: el, start: 'top 70%', once: true, onEnter: () => void play() });
}
setupConsole();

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
    return;
  }
  const pct = $('[data-loader-pct]');
  const fill = $('[data-loader-fill]');
  let stage: Stage;
  try {
    const { Stage } = await import('./stage');
    stage = new Stage(canvas);
    await stage.load('/tk1', (share) => {
      if (pct) pct.textContent = `${Math.round(share * 100)}%`;
      if (fill) fill.style.transform = `scaleX(${share})`;
    });
  } catch (error) {
    console.error(error);
    root.classList.add('no-webgl');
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
    stage.setHighlight(el ? (el.dataset.group as Group) : null);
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

  stage.start();
  ScrollTrigger.refresh();
}

void setupStage();

window.addEventListener('load', () => ScrollTrigger.refresh());
