import { defineConfig } from 'astro/config';
import inlineScriptHashes from './scripts/csp.mjs';

export default defineConfig({
  site: 'https://totalkinematics.tech',
  build: { inlineStylesheets: 'auto' },
  integrations: [inlineScriptHashes()],
});
