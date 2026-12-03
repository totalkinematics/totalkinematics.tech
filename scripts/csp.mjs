// Writes the hash of every inline script into the Content-Security-Policy of dist/_headers as the build ends, where
// public/_headers says {inline-scripts}. The policy allows an inline script only by its hash, so a hash copied in by
// hand would block the script the day it changed; this way the policy and the pages come from the same build.
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TOKEN = '{inline-scripts}';

/** The 'sha256-…' source for each distinct inline script in these pages. Throws on what the policy blocks and no
 * hash can allow: an event handler attribute or a javascript: link. */
export function inlineScriptSources(pages) {
  const sources = new Set();
  for (const { name, html } of pages) {
    for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
      if (/(?:^|\s)src\s*=/i.test(attributes)) continue;  // not data-src: that script is inline and needs its hash
      sources.add(`'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`);
    }
    const handler = html.match(/<[a-z][^>]*?\son[a-z]+\s*=/i);
    if (handler) throw new Error(`${name}: the policy blocks the event handler in ${handler[0].slice(0, 80)}`);
    if (/\shref\s*=\s*["']?\s*javascript:/i.test(html)) throw new Error(`${name}: the policy blocks javascript: links`);
  }
  return [...sources].sort();
}

async function htmlFiles(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile() && e.name.endsWith('.html')).map((e) => join(e.parentPath, e.name));
}

/** Put the hashes for the pages under `dir` into `dir`/_headers. */
export async function writeInlineScriptHashes(dir) {
  const headersPath = join(dir, '_headers');
  const headers = await readFile(headersPath, 'utf8');
  const uses = headers.split(TOKEN).length - 1;
  if (uses !== 1) throw new Error(`_headers says ${TOKEN} ${uses} times, not once`);
  const pages = await Promise.all((await htmlFiles(dir)).map(async (path) => ({ name: path.slice(dir.length), html: await readFile(path, 'utf8') })));
  const sources = inlineScriptSources(pages);
  await writeFile(headersPath, headers.replace(TOKEN, sources.join(' ')).replace(/ +;/g, ';'));
  return sources;
}

/** The Astro integration. */
export default function inlineScriptHashes() {
  return {
    name: 'inline-script-hashes',
    hooks: {
      'astro:build:done': async ({ dir, logger }) => {
        const sources = await writeInlineScriptHashes(fileURLToPath(dir));
        logger.info(`${sources.length} inline script(s) allowed by hash in _headers`);
      },
    },
  };
}
