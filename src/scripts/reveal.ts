/** Fades each [data-reveal] element in the first time it scrolls into view (the styles are in global.css). An element
 * that takes focus shows at once, so a keyboard user never lands on something invisible. */
export function setupReveal(signal: AbortSignal) {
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
  document.querySelectorAll('[data-reveal]').forEach((el) => revealer.observe(el));
  document.documentElement.classList.add('reveal-ready');
  document.addEventListener(
    'focusin',
    (e) => {
      const reveal = (e.target as Element | null)?.closest('[data-reveal]:not(.in)');
      if (reveal) {
        reveal.classList.add('in');
        revealer.unobserve(reveal);
      }
    },
    { signal },
  );
  signal.addEventListener('abort', () => revealer.disconnect());
}
