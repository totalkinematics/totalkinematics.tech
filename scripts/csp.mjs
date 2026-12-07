// Writes the hash of every inline script into the Content-Security-Policy of dist/_headers as the build ends, where
// public/_headers says {inline-scripts}. The policy allows an inline script only by its hash, so a hash copied in by
// hand would block the script the day it changed; this way the policy and the pages come from the same build.
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TOKEN = '{inline-scripts}';

// Executable inline script types governed by CSP script-src (HTML living standard).
const EXECUTABLE_SCRIPT_TYPES = new Set([
  '',
  'module',
  'importmap',
  'speculationrules',
  'text/javascript',
  'application/javascript',
  'text/ecmascript',
  'application/ecmascript',
  'text/jscript',
  'text/livescript',
  'text/x-javascript',
  'application/x-javascript',
  'text/x-ecmascript',
  'application/x-ecmascript',
  'text/javascript1.0',
  'text/javascript1.1',
  'text/javascript1.2',
  'text/javascript1.3',
  'text/javascript1.4',
  'text/javascript1.5',
]);

/** Parse HTML start-tag attributes cleanly, keeping quoted attribute values out of attribute-name matching. */
function parseAttributes(raw) {
  const attrs = new Map();
  for (const match of raw.matchAll(/([a-zA-Z_:][^\s=/>]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const attrName = match[1].toLowerCase();
    const attrValue = match[2] ?? match[3] ?? match[4] ?? '';
    if (!attrs.has(attrName)) attrs.set(attrName, attrValue);
  }
  return attrs;
}

/** The 'sha256-…' source for each distinct inline script in these pages. Throws on what the policy blocks and no
 * hash can allow: an event handler attribute or a javascript: link. */
export function inlineScriptSources(pages) {
  const sources = new Set();
  // Single-pass scan for HTML comments and <script>/<style> raw-text elements so commented-out scripts are not hashed,
  // raw-text bodies do not trigger tag false positives, and '<!--' inside a script string cannot mask following markup.
  const blocks = /<!--[\s\S]*?-->|<(script|style)\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/\1\s*>/gi;
  for (const { name, html } of pages) {
    const markup = html.replace(blocks, (_full, tag, attributes, body) => {
      if (!tag) return '';
      if (tag.toLowerCase() === 'script') {
        const attrs = parseAttributes(attributes);
        if (!attrs.has('src')) {
          const type = (attrs.get('type') ?? '').trim().toLowerCase().split(';')[0].trim();
          if (EXECUTABLE_SCRIPT_TYPES.has(type)) {
            sources.add(`'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`);
          }
        }
      }
      // Keep the opening tag so event-handler attributes on <script>/<style> are still rejected below.
      return `<${tag}${attributes}></${tag}>`;
    });
    for (const [tag, , attributes] of markup.matchAll(/<([a-z][a-z0-9:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
      const attrs = parseAttributes(attributes);
      for (const [attrName, attrValue] of attrs) {
        if (/^on[a-z]+$/.test(attrName)) {
          throw new Error(`${name}: the policy blocks the event handler in ${tag.slice(0, 80)}`);
        }
        if (attrName === 'href' && /^\s*javascript:/i.test(attrValue)) {
          throw new Error(`${name}: the policy blocks javascript: links`);
        }
      }
    }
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
