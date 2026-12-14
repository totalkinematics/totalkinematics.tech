// The paper reader: draws a PDF from the papers repository into the page with PDF.js. Each page is a canvas with
// PDF.js's text layer over it, so the text can be selected and found with the browser's search, and its links work.
// Pages are drawn as they come near the screen and let go when far from it, so a long paper holds little memory.
import { AnnotationMode, getDocument, GlobalWorkerOptions, RenderingCancelledException, TextLayer, Util } from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
import workerSrc from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerSrc;

const NAV = 96; // the fixed nav and some air, where a jump to a page stops
const DPR = Math.min(window.devicePixelRatio || 1, 2);

interface Slot {
  i: number;
  el: HTMLElement;
  page: PDFPageProxy;
  width: number; // the page's width in PDF units
  canvas: HTMLCanvasElement | null;
  drawnAt: number; // the CSS width the canvas was drawn for
  task: RenderTask | null;
  near: boolean;
  dressed: boolean; // the text and link layers are built
}

const reader = document.querySelector<HTMLElement>('[data-reader]');
if (reader) void open(reader);

async function open(reader: HTMLElement) {
  const holder = reader.querySelector<HTMLElement>('[data-pages]')!;
  const status = reader.querySelector<HTMLElement>('[data-status]')!;
  const count = document.querySelector<HTMLElement>('[data-count]');
  const counter = document.querySelector<HTMLElement>('[data-counter]');
  const bar = document.querySelector<HTMLElement>('[data-progress]');
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');

  const loading = getDocument({ url: reader.dataset.src!, enableXfa: false });
  loading.onProgress = ({ loaded, total }: { loaded: number; total: number }) => {
    if (total) reader.style.setProperty('--loaded', String(Math.min(1, loaded / total)));
  };

  let pdf: PDFDocumentProxy;
  let slots: Slot[];
  try {
    pdf = await loading.promise;
    const pages = await Promise.all(Array.from({ length: pdf.numPages }, (_, i) => pdf.getPage(i + 1)));
    slots = pages.map((page, i) => place(page, i, pages.length));
  } catch (error) {
    console.warn('The paper did not load', error);
    reader.classList.add('failed');
    status.hidden = false;
    status.querySelector('[data-status-text]')!.textContent = 'The paper did not load here.';
    return;
  }

  status.hidden = true;
  reader.classList.add('ready');
  if (count) count.textContent = `${slots.length} ${slots.length === 1 ? 'page' : 'pages'}`;
  if (counter) counter.dataset.total = String(slots.length);

  function place(page: PDFPageProxy, i: number, total: number): Slot {
    const { width, height } = page.getViewport({ scale: 1 });
    const el = document.createElement('div');
    el.className = 'page';
    el.id = `page-${i + 1}`;
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', `Page ${i + 1} of ${total}`);
    el.style.aspectRatio = `${width} / ${height}`;
    el.style.setProperty('--i', String(Math.min(i, 6)));
    holder.append(el);
    return { i, el, page, width, canvas: null, drawnAt: 0, task: null, near: false, dressed: false };
  }

  // The text layer sizes itself from --scale-factor, so a change of width only has to set it again.
  const scaleOf = (s: Slot) => s.el.clientWidth / s.width;
  const setScale = () => slots.forEach((s) => s.el.style.setProperty('--scale-factor', String(scaleOf(s))));
  setScale();

  // One page is drawn at a time, the one nearest the middle of the screen first.
  const wanted = new Set<Slot>();
  let busy = false;
  const stale = (s: Slot) => !s.canvas || Math.abs(s.drawnAt - s.el.clientWidth) > s.el.clientWidth * 0.1;
  async function pump() {
    if (busy) return;
    busy = true;
    while (wanted.size) {
      const mid = window.innerHeight / 2;
      const next = [...wanted].reduce((a, b) => {
        const da = Math.abs(a.el.getBoundingClientRect().top - mid);
        const db = Math.abs(b.el.getBoundingClientRect().top - mid);
        return db < da ? b : a;
      });
      wanted.delete(next);
      if (next.near && stale(next)) await draw(next).catch((e) => console.warn(`Page ${next.i + 1} did not draw`, e));
    }
    busy = false;
  }

  async function draw(s: Slot) {
    const cssWidth = s.el.clientWidth;
    if (!cssWidth) return;
    const viewport = s.page.getViewport({ scale: (cssWidth / s.width) * DPR });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.setAttribute('aria-hidden', 'true');
    s.task?.cancel();
    const task = s.page.render({ canvas, viewport, annotationMode: AnnotationMode.ENABLE });
    s.task = task;
    try {
      await task.promise;
    } catch (e) {
      if (e instanceof RenderingCancelledException) return;
      throw e;
    } finally {
      if (s.task === task) s.task = null;
    }
    if (!s.near) return free(canvas);
    if (s.canvas) {
      s.canvas.replaceWith(canvas);
      free(s.canvas);
    } else {
      s.el.prepend(canvas);
    }
    s.canvas = canvas;
    s.drawnAt = cssWidth;
    s.el.classList.add('drawn');
    if (!s.dressed) {
      s.dressed = true;
      await dress(s);
    }
  }

  function free(canvas: HTMLCanvasElement) {
    canvas.width = 0;
    canvas.height = 0;
    canvas.remove();
  }

  function letGo(s: Slot) {
    s.task?.cancel();
    if (s.canvas) free(s.canvas);
    s.canvas = null;
    s.drawnAt = 0;
    s.el.classList.remove('drawn');
  }

  // The text layer, then a link over each link annotation. Links are placed in percentages of the page, so they
  // follow its width without being placed again.
  async function dress(s: Slot) {
    const text = document.createElement('div');
    text.className = 'textLayer';
    s.el.append(text);
    const layer = new TextLayer({
      textContentSource: s.page.streamTextContent({ includeMarkedContent: true, disableNormalization: true }),
      container: text,
      viewport: s.page.getViewport({ scale: scaleOf(s) }),
    });
    await layer.render();

    if (s.page.rotate % 360 !== 0) return;
    const [x0, y0, x1, y1] = s.page.view;
    const w = x1 - x0;
    const h = y1 - y0;
    const links = document.createElement('div');
    links.className = 'links';
    for (const a of await s.page.getAnnotations({ intent: 'display' })) {
      if (a.subtype !== 'Link') continue;
      const url: string | undefined = a.url;
      if (!url && !a.dest) continue;
      const [ax0, ay0, ax1, ay1] = Util.normalizeRect(a.rect);
      const link = document.createElement('a');
      link.style.left = `${((ax0 - x0) / w) * 100}%`;
      link.style.top = `${((y1 - ay1) / h) * 100}%`;
      link.style.width = `${((ax1 - ax0) / w) * 100}%`;
      link.style.height = `${((ay1 - ay0) / h) * 100}%`;
      if (url) {
        if (!/^(https?|mailto):/i.test(url)) continue;
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.setAttribute('aria-label', url.replace(/^mailto:/i, ''));
      } else {
        link.href = '#';
        link.setAttribute('aria-label', 'Go to the place this refers to in the paper');
        link.addEventListener('click', (e) => {
          e.preventDefault();
          void jump(a.dest);
        });
      }
      links.append(link);
    }
    if (links.childElementCount) s.el.append(links);
  }

  /** Scroll to a destination inside the paper: a name, or [page, mode, ...arguments]. */
  async function jump(dest: unknown) {
    const explicit = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
    if (!Array.isArray(explicit)) return;
    const [ref, mode, ...args] = explicit as [unknown, { name?: string } | undefined, ...(number | null)[]];
    const index = Number.isInteger(ref) ? (ref as number) : await pdf.getPageIndex(ref as never);
    const s = slots[index];
    if (!s) return;
    const [, , , y1] = s.page.view;
    const [, y0] = s.page.view;
    const top = mode?.name === 'XYZ' ? args[1] : mode?.name === 'FitH' || mode?.name === 'FitBH' ? args[0] : null;
    const frac = typeof top === 'number' ? Math.min(1, Math.max(0, (y1 - top) / (y1 - y0))) : 0;
    const y = s.el.getBoundingClientRect().top + window.scrollY + frac * s.el.clientHeight - NAV;
    window.scrollTo({ top: y, behavior: reduced.matches ? 'instant' : 'smooth' });
  }

  // Pages within a screen and a half of the view are drawn; pages beyond three screens give up their canvas.
  const near = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const s = slots[Number((e.target as HTMLElement).id.slice(5)) - 1];
        s.near = e.isIntersecting;
        if (s.near) wanted.add(s);
      }
      void pump();
    },
    { rootMargin: '150% 0px' },
  );
  const far = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) continue;
        letGo(slots[Number((e.target as HTMLElement).id.slice(5)) - 1]);
      }
    },
    { rootMargin: '300% 0px' },
  );
  slots.forEach((s) => {
    near.observe(s.el);
    far.observe(s.el);
  });

  let resizeTimer = 0;
  new ResizeObserver(() => {
    setScale();
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      slots.forEach((s) => s.near && stale(s) && wanted.add(s));
      void pump();
    }, 150);
  }).observe(holder);

  // The page counter and the reading bar follow the page at the middle of the screen.
  let frame = 0;
  const follow = () => {
    frame = 0;
    const mid = window.innerHeight / 2;
    const box = holder.getBoundingClientRect();
    const progress = Math.min(1, Math.max(0, (mid - box.top) / box.height));
    bar?.style.setProperty('--progress', String(progress));
    if (!counter) return;
    const at = slots.findIndex((s) => s.el.getBoundingClientRect().bottom > mid);
    const page = at === -1 ? slots.length : at + 1;
    counter.textContent = `${String(page).padStart(2, '0')} / ${String(slots.length).padStart(2, '0')}`;
    counter.classList.toggle('on', box.top < mid && box.bottom > mid);
  };
  const onScroll = () => {
    if (!frame) frame = requestAnimationFrame(follow);
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll, { passive: true });
  follow();

  // A link to #page-7 opens the paper at page 7.
  const target = /^#page-(\d+)$/.exec(location.hash);
  if (target) {
    const s = slots[Number(target[1]) - 1];
    if (s) requestAnimationFrame(() => window.scrollTo({ top: s.el.getBoundingClientRect().top + window.scrollY - NAV, behavior: 'instant' }));
  }
}
