/** The phone menu: the Sections button opens it; Escape or a click outside closes it. Returns the function that closes it. */
export function setupNavMenu(signal: AbortSignal): () => void {
  const header = document.querySelector<HTMLElement>('[data-nav]');
  const toggle = document.querySelector<HTMLButtonElement>('[data-nav-toggle]');
  const close = () => {
    if (!header || !toggle) return;
    header.classList.remove('nav-open');
    toggle.setAttribute('aria-expanded', 'false');
  };
  if (!header || !toggle) return close;
  toggle.addEventListener('click', () => {
    const open = header.classList.toggle('nav-open');
    toggle.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && header.classList.contains('nav-open')) {
        close();
        toggle.focus();
      }
    },
    { signal },
  );
  document.addEventListener(
    'click',
    (e) => {
      if (header.classList.contains('nav-open') && e.target instanceof Node && !header.contains(e.target)) {
        close();
      }
    },
    { signal },
  );
  return close;
}
