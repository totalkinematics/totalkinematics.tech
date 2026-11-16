import Lenis from 'lenis';
import { gsap } from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import { chapters } from '../data/site';
import type { Stage, Telemetry } from './stage';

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
    if (lenis) lenis.scrollTo(target as HTMLElement, { duration: 1.6 });
    else target.scrollIntoView();
  });
}

function setupParts() {
  const section = $('[data-parts]');
  const track = $('[data-parts-track]');
  const index = $('[data-parts-index]');
  if (!section || !track) return;
  const sheets = $$('.sheet', track);
  ScrollTrigger.matchMedia({
    '(min-width: 901px)': () => {
      const distance = () => Math.max(track.scrollWidth - window.innerWidth, 0);
      const tween = gsap.to(track, {
        x: () => -distance(),
        ease: 'none',
        scrollTrigger: {
          trigger: section,
          start: 'top top',
          end: () => `+=${distance()}`,
          pin: '[data-parts-pin]',
          scrub: 0.4,
          invalidateOnRefresh: true,
          onUpdate: (self) => {
            if (!index) return;
            const i = Math.min(Math.floor(self.progress * sheets.length), sheets.length - 1);
            index.textContent = String(i + 1).padStart(2, '0');
          },
        },
      });
      return () => tween.kill();
    },
  });
}
setupParts();

ScrollTrigger.create({
  start: 80,
  end: 'max',
  onToggle: (self) => root.classList.toggle('scrolled', self.isActive),
});

const navLinks = $$<HTMLAnchorElement>('[data-nav-link]');
for (const link of navLinks) {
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
$$('[data-reveal], [data-chart]').forEach((el) => revealer.observe(el));

for (const el of $$('[data-count]')) {
  const target = el.dataset.count!;
  const decimals = target.includes('.') ? target.split('.')[1].length : 0;
  const value = Number(target);
  const state = { v: 0 };
  el.textContent = (0).toFixed(decimals);
  ScrollTrigger.create({
    trigger: el,
    start: 'top 90%',
    once: true,
    onEnter: () =>
      gsap.to(state, {
        v: value,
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
      scrollTrigger: { trigger: '[data-close] .mark', start: 'top 95%', end: 'bottom 30%', scrub: 0.8 },
    },
  );
}


function setupConsole() {
  const el = $('[data-console]');
  if (!el) return;
  const rows = $$('.row', el);
  const clock = $('[data-console-clock]', el);
  const chips = new Map($$('.tools li').map((li) => [li.textContent!.trim(), li]));
  let started = false;
  let robotTime = 0;

  const show = async () => {
    for (const row of rows) {
      row.classList.add('shown');
      const ms = Number(row.dataset.ms) || 0;
      if (row.classList.contains('call')) {
        const name = $('.fn', row)?.textContent ?? '';
        const chip = chips.get(name) ?? chips.get('say / listen');
        chip?.classList.add('hit');
        row.classList.add('pending');
        const wait = reduced ? 0 : Math.min(250 + ms * 0.06, 900);
        const from = robotTime;
        robotTime += ms / 1000;
        const t0 = performance.now();
        await new Promise<void>((done) => {
          const step = () => {
            const k = Math.min((performance.now() - t0) / Math.max(wait, 1), 1);
            if (clock) clock.textContent = `t+${(from + (robotTime - from) * k).toFixed(1).padStart(4, '0')} s`;
            if (k < 1) requestAnimationFrame(step);
            else done();
          };
          step();
        });
        row.classList.remove('pending');
        setTimeout(() => chip?.classList.remove('hit'), 900);
      }
      await new Promise((r) => setTimeout(r, reduced ? 0 : row.classList.contains('user') ? 700 : 260));
    }
  };

  ScrollTrigger.create({
    trigger: el,
    start: 'top 70%',
    once: true,
    onEnter: () => {
      if (started) return;
      started = true;
      void show();
    },
  });
}
setupConsole();

function setupBench() {
  const rig = $('[data-bench]');
  const lanes = $('[data-lanes]');
  if (!rig || !lanes) return;
  const clock = $('[data-bench-clock]', rig);
  const buttons = $$<HTMLButtonElement>('[data-agent]', rig);
  const SPAN = 40;
  const DURATION = 5200;
  let frame = 0;

  const play = () => {
    cancelAnimationFrame(frame);
    const set = $$('.set', lanes).find((s) => !s.hidden)!;
    const lanesShown = $$('.lane', set).map((el) => ({ el, end: Number(el.dataset.end) }));
    const t0 = performance.now();
    lanes.style.setProperty('--ph', '1');
    const step = () => {
      const p = reduced ? 1 : Math.min((performance.now() - t0) / DURATION, 1);
      lanes.style.setProperty('--p', p.toFixed(4));
      if (clock) clock.textContent = `t ${(p * SPAN).toFixed(1).padStart(4, '0')} s`;
      for (const lane of lanesShown) lane.el.classList.toggle('done', p >= lane.end);
      if (p < 1) frame = requestAnimationFrame(step);
      else lanes.style.setProperty('--ph', '0');
    };
    step();
  };

  for (const b of buttons) {
    b.addEventListener('click', () => {
      for (const o of buttons) o.setAttribute('aria-selected', String(o === b));
      for (const s of $$('.set', lanes)) s.hidden = s.dataset.set !== b.dataset.agent;
      play();
    });
  }
  lanes.style.setProperty('--p', '0');
  ScrollTrigger.create({ trigger: rig, start: 'top 70%', once: true, onEnter: play });
}
setupBench();

function webglAvailable() {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch {
    return false;
  }
}

async function setupStage() {
  const canvas = $<HTMLCanvasElement>('[data-stage-canvas]');
  if (!canvas) return;
  if (!webglAvailable()) {
    root.classList.add('no-webgl');
    return;
  }
  const { Stage } = await import('./stage');
  const stage: Stage = new Stage(canvas);
  const drag = $('[data-drag]');
  if (drag) stage.enableDrag(drag);

  const pct = $('[data-loader-pct]');
  const fill = $('[data-loader-fill]');
  await stage.load('/tk1', (share) => {
    if (pct) pct.textContent = `${Math.round(share * 100)}%`;
    if (fill) fill.style.transform = `scaleX(${share})`;
  });
  root.classList.add('stage-ready');

  const rows = $$('[data-joint]');
  const angleCells = rows.map((r) => $('[data-angle]', r)!);
  const fills = rows.map((r) => $('[data-fill]', r)!);
  let lastHud = 0;
  stage.onTelemetry = (t: Telemetry) => {
    const now = performance.now();
    if (now - lastHud < 66) return;
    lastHud = now;
    for (let i = 0; i < rows.length; i++) {
      const angle = (t.values[i * 2] * 180) / Math.PI;
      const torque = t.values[i * 2 + 1];
      const share = Math.max(-1, Math.min(1, torque / t.joints[i].rated));
      angleCells[i].textContent = `${angle >= 0 ? '+' : '−'}${Math.abs(angle).toFixed(1)}°`;
      fills[i].style.width = `${(Math.abs(share) * 50).toFixed(1)}%`;
      fills[i].style.transform = share < 0 ? 'translateX(-100%)' : 'none';
      fills[i].classList.toggle('hot', Math.abs(share) > 0.75);
    }
  };

  const stageSections = $$('[data-stage]');
  const visible = new Set<Element>();
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) e.isIntersecting ? visible.add(e.target) : visible.delete(e.target);
    stage.setVisible(visible.size > 0);
  });
  stageSections.forEach((s) => io.observe(s));

  ScrollTrigger.create({
    trigger: '.hero',
    start: 'top top',
    end: 'bottom top',
    onEnterBack: () => {
      stage.setShot('hero');
      stage.setHighlight(null);
      stage.setFocus(null);
    },
  });

  const chapterEls = $$('[data-chapter]');
  const activate = (el: HTMLElement | null) => {
    for (const c of chapterEls) {
      const on = c === el;
      c.classList.toggle('active', on);
      const layer = $('.callouts', c);
      if (layer) layer.hidden = !on;
    }
    if (!el) return;
    const id = el.dataset.chapter!;
    stage.setShot(el.dataset.shot!);
    stage.setHighlight((el.dataset.group as Parameters<Stage['setHighlight']>[0]) ?? null);
    stage.setFocus(null);
    const data = chapters.find((c) => c.id === id);
    stage.setCallouts(
      data
        ? $$('.callout', el).map((node) => ({ link: node.dataset.link!, el: node }))
        : [],
    );
  };
  for (const el of chapterEls) {
    ScrollTrigger.create({
      trigger: el,
      start: 'top 55%',
      end: 'bottom 55%',
      onToggle: (self) => {
        if (self.isActive) activate(el);
      },
    });
  }
  ScrollTrigger.create({
    trigger: '.chapters',
    start: 'top 55%',
    end: 'bottom 55%',
    onLeave: () => activate(null),
    onLeaveBack: () => {
      activate(null);
      stage.setShot('hero');
      stage.setHighlight(null);
    },
  });

  for (const row of $$<HTMLTableRowElement>('tr[data-links]')) {
    const links = row.dataset.links!.split(' ');
    const on = () => stage.setFocus(links);
    const off = () => stage.setFocus(null);
    row.addEventListener('pointerenter', on);
    row.addEventListener('pointerleave', off);
    row.addEventListener('focus', on);
    row.addEventListener('blur', off);
  }

  stage.start();
  ScrollTrigger.refresh();
}

void setupStage();

window.addEventListener('load', () => ScrollTrigger.refresh());
