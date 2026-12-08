// Writes the hash of every inline script into the Content-Security-Policy of dist/_headers as the build ends, where
// public/_headers says {inline-scripts}. The policy allows an inline script only by its hash, so a hash copied in by
// hand would block the script the day it changed; this way the policy and the pages come from the same build.
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TOKEN = '{inline-scripts}';
const CLOUDFLARE_MAX_HEADER_LINE = 2000;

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

const URL_ATTRS = new Set(['href', 'xlink:href', 'action', 'formaction', 'src', 'data']);

const NAMED_ENTITIES = new Map([
  ['colon', ':'],
  ['tab', '\t'],
  ['newline', '\n'],
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
]);

/** Decode numeric and relevant named HTML character references for URL scheme inspection. */
function decodeHtmlEntities(value) {
  return value.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));?/gi, (match, hex, dec, named) => {
    if (hex) {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (dec) {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    const resolved = NAMED_ENTITIES.get(named.toLowerCase());
    return resolved ?? match;
  });
}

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

/** Find the closing `>` of an HTML start tag starting at `start` (after `<tagName`), honoring single/double quotes. */
function findTagEnd(html, start) {
  let quote = '';
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

/** Find the end index (exclusive) of an HTML5 comment starting at `<!--`, handling `<!-->`, `<!--->`, `-->`, and `--!>`. */
function findCommentEnd(html, start) {
  if (html.startsWith('<!-->', start)) return start + 5;
  if (html.startsWith('<!--->', start)) return start + 6;
  let i = start + 4;
  while (i < html.length) {
    const dash = html.indexOf('--', i);
    if (dash === -1) return html.length;
    if (html[dash + 2] === '>') return dash + 3;
    if (html[dash + 2] === '!' && html[dash + 3] === '>') return dash + 4;
    i = dash + 1;
  }
  return html.length;
}

/** The 'sha256-…' source for each distinct inline script in these pages. Throws on what the policy blocks and no
 * hash can allow: an event handler attribute, a srcdoc attribute, or a javascript: URL. */
export function inlineScriptSources(pages) {
  const sources = new Set();
  for (const { name, html } of pages) {
    let i = 0;
    while (i < html.length) {
      const lt = html.indexOf('<', i);
      if (lt === -1) break;
      if (html.startsWith('<!--', lt)) {
        i = findCommentEnd(html, lt);
        continue;
      }
      if (html.startsWith('<![CDATA[', lt)) {
        const end = html.indexOf(']]>', lt + 9);
        i = end === -1 ? html.length : end + 3;
        continue;
      }
      if (html[lt + 1] === '!' || html[lt + 1] === '?' || html[lt + 1] === '/') {
        const gt = html.indexOf('>', lt + 2);
        i = gt === -1 ? html.length : gt + 1;
        continue;
      }
      const tagMatch = /^[a-zA-Z][a-zA-Z0-9:-]*/.exec(html.slice(lt + 1));
      if (!tagMatch) {
        i = lt + 1;
        continue;
      }
      const tagName = tagMatch[0];
      const tagLower = tagName.toLowerCase();
      const attrStart = lt + 1 + tagName.length;
      const gt = findTagEnd(html, attrStart);
      if (gt === -1) break;
      const fullTag = html.slice(lt, gt + 1);
      const rawAttrs = html.slice(attrStart, gt);
      const selfClosing = rawAttrs.trimEnd().endsWith('/');
      const attrs = parseAttributes(rawAttrs);

      for (const [attrName, attrValue] of attrs) {
        if (/^on[a-z]+$/.test(attrName)) {
          throw new Error(`${name}: the policy blocks the event handler in ${fullTag.slice(0, 80)}`);
        }
        if (attrName === 'srcdoc') {
          throw new Error(`${name}: the policy blocks srcdoc attributes`);
        }
        if (URL_ATTRS.has(attrName)) {
          const decoded = decodeHtmlEntities(attrValue).replace(/[\x00-\x20]+/g, '');
          if (/^javascript:/i.test(decoded)) {
            throw new Error(`${name}: the policy blocks javascript: links`);
          }
        }
      }

      i = gt + 1;
      if ((tagLower === 'script' || tagLower === 'style') && !selfClosing) {
        const closeRe = new RegExp(`</${tagLower}(?:[\\s/][^>]*)?>`, 'gi');
        closeRe.lastIndex = i;
        const closeMatch = closeRe.exec(html);
        const bodyEnd = closeMatch ? closeMatch.index : html.length;
        const body = html.slice(i, bodyEnd);
        if (tagLower === 'script' && !attrs.has('src') && !attrs.has('href') && !attrs.has('xlink:href')) {
          const type = (attrs.get('type') ?? '').trim().toLowerCase();
          if (EXECUTABLE_SCRIPT_TYPES.has(type)) {
            // HTML5 §13.2.3.5 preprocesses CRLF and lone CR to LF before script parsing and CSP hash verification.
            const normalized = body.replace(/\r\n?/g, '\n');
            sources.add(`'sha256-${createHash('sha256').update(normalized, 'utf8').digest('base64')}'`);
          }
        }
        i = closeMatch ? closeMatch.index + closeMatch[0].length : html.length;
      }
    }
  }
  return [...sources].sort();
}

async function htmlFiles(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.html'))
    .map((e) => join(e.parentPath, e.name))
    .sort();
}

/** Put the hashes for the pages under `dir` into `dir`/_headers. */
export async function writeInlineScriptHashes(dir) {
  const headersPath = join(dir, '_headers');
  const headers = await readFile(headersPath, 'utf8');
  const uses = headers.split(TOKEN).length - 1;
  if (uses !== 1) throw new Error(`_headers says ${TOKEN} ${uses} times, not once`);
  const pages = await Promise.all(
    (await htmlFiles(dir)).map(async (path) => ({ name: path.slice(dir.length), html: await readFile(path, 'utf8') })),
  );
  const sources = inlineScriptSources(pages);
  const outLines = headers.split(/\r?\n/).map((line) => {
    if (!line.includes(TOKEN)) return line;
    const indent = line.match(/^\s*/)[0];
    const body = line
      .slice(indent.length)
      .replace(TOKEN, () => sources.join(' '))
      .replace(/ {2,}/g, ' ')
      .replace(/ +;/g, ';')
      .trimEnd();
    return `${indent}${body}`;
  });
  for (const [idx, line] of outLines.entries()) {
    if (line.length >= CLOUDFLARE_MAX_HEADER_LINE) {
      throw new Error(`_headers line ${idx + 1} is ${line.length} chars (Cloudflare limit < ${CLOUDFLARE_MAX_HEADER_LINE})`);
    }
  }
  await writeFile(headersPath, outLines.join('\n'));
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
