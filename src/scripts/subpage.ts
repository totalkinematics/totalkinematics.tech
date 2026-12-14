// What every page but the home page runs: the phone menu, the nav's backdrop once the page scrolls, and the reveals.
import { setupNavMenu } from './nav';
import { setupReveal } from './reveal';

const root = document.documentElement;
const signal = new AbortController().signal;
setupNavMenu(signal);
setupReveal(signal);
const onScroll = () => root.classList.toggle('scrolled', window.scrollY > 80);
window.addEventListener('scroll', onScroll, { passive: true });
onScroll();
