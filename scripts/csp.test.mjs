// node --test scripts/*.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TOKEN, inlineScriptSources, writeInlineScriptHashes } from './csp.mjs';

const hash = (body) => `'sha256-${createHash('sha256').update(body).digest('base64')}'`;
const SWAP = "\n      document.documentElement.classList.replace('no-js', 'js');\n    ";

test('an inline script is allowed by the hash of exactly its text, an outside one not at all', () => {
  const html = `<head><script>${SWAP}</script><script type="module" src="/_astro/a.js"></script></head>`;
  assert.deepEqual(inlineScriptSources([{ name: 'a', html }]), [hash(SWAP)]);
});

test('an inline script with a data-src attribute still gets its hash', () => {
  const sources = inlineScriptSources([{ name: 'a', html: `<script data-src="x">${SWAP}</script>` }]);
  assert.equal(sources.length, 1);
});

test('src= inside a quoted attribute value does not skip hashing an inline script', () => {
  const sources = inlineScriptSources([{ name: 'a', html: `<script data-info="foo src=bar">${SWAP}</script>` }]);
  assert.deepEqual(sources, [hash(SWAP)]);
});

test('non-executable JSON data script blocks are not hashed, while module and importmap scripts are', () => {
  const html = [
    '<script type="application/ld+json">{"@type":"Organization"}</script>',
    '<script type="application/json">{"a":1}</script>',
    '<script type="module">console.log(1);</script>',
    '<script type="importmap">{"imports":{}}</script>',
  ].join('');
  assert.deepEqual(
    inlineScriptSources([{ name: 'a', html }]),
    [hash('console.log(1);'), hash('{"imports":{}}')].sort(),
  );
});

test('a script changed by one character gets a new hash', () => {
  const [before] = inlineScriptSources([{ name: 'a', html: `<script>${SWAP}</script>` }]);
  const [after] = inlineScriptSources([{ name: 'a', html: `<script>${SWAP.replace('js', 'JS')}</script>` }]);
  assert.notEqual(before, after);
});

test('the same script on two pages is listed once', () => {
  const page = { html: `<script>${SWAP}</script>` };
  assert.equal(inlineScriptSources([{ name: 'a', ...page }, { name: 'b', ...page }]).length, 1);
});

test('an event handler attribute or a javascript: link fails the build', () => {
  assert.throws(() => inlineScriptSources([{ name: 'a', html: '<button onclick="go()">' }]), /event handler/);
  assert.throws(() => inlineScriptSources([{ name: 'a', html: '<a href="javascript:go()">' }]), /javascript:/);
  assert.throws(() => inlineScriptSources([{ name: 'a', html: '<script onload="go()" src="/a.js"></script>' }]), /event handler/);
  assert.deepEqual(inlineScriptSources([{ name: 'a', html: '<meta content="turn on the robot">' }]), []);
});

test('HTML comments and script/style raw-text bodies do not trigger false positives or spurious script hashes', () => {
  const body = `const html = '<div onclick="x"><a href="javascript:y"></a></div>';`;
  const html = [
    '<!-- <div onclick="x"></div> <script>commentedOut()</script> -->',
    `<style>/* <div onclick="x"> */ .a::after { content: "<a href='javascript:x'>"; }</style>`,
    `<script>${body}</script>`,
  ].join('');
  assert.deepEqual(inlineScriptSources([{ name: 'a', html }]), [hash(body)]);

  // A '<!--' string inside a script must not swallow following real markup into a fake comment.
  assert.throws(
    () => inlineScriptSources([{ name: 'a', html: `<script>const s = '<!--';</script><button onclick="go()"></button><!-- end -->` }]),
    /event handler/,
  );
});

test('the build writes the hashes of every page under dist into _headers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csp-'));
  await mkdir(join(dir, 'deep'));
  await writeFile(join(dir, 'index.html'), `<script>${SWAP}</script>`);
  await writeFile(join(dir, 'deep', '404.html'), '<script>let x = 1;</script>');
  await writeFile(join(dir, '_headers'), `/*\n  Content-Security-Policy: script-src 'self' ${TOKEN}; object-src 'none'\n`);
  await writeInlineScriptHashes(dir);
  const written = await readFile(join(dir, '_headers'), 'utf8');
  assert.ok(written.includes(hash(SWAP)) && written.includes(hash('let x = 1;')), written);
  assert.ok(!written.includes(TOKEN));
});

test('a _headers without the place for the hashes fails the build', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csp-'));
  await writeFile(join(dir, 'index.html'), `<script>${SWAP}</script>`);
  await writeFile(join(dir, '_headers'), "/*\n  Content-Security-Policy: script-src 'self'\n");
  await assert.rejects(writeInlineScriptHashes(dir), /0 times/);
});

test('CRLF and lone CR inside inline scripts produce the exact same LF-normalized CSP hash', () => {
  const lf = inlineScriptSources([{ name: 'lf', html: `<script>\n  const a = 1;\n</script>` }]);
  const crlf = inlineScriptSources([{ name: 'crlf', html: `<script>\r\n  const a = 1;\r\n</script>` }]);
  const cr = inlineScriptSources([{ name: 'cr', html: `<script>\r  const a = 1;\r</script>` }]);
  assert.deepEqual(crlf, lf);
  assert.deepEqual(cr, lf);
});

test('hardened HTML scanner blocks entity/whitespace/non-href javascript: URIs, srcdoc, and parser bypasses', () => {
  // Entity-encoded and ASCII-control-obfuscated javascript: URIs.
  assert.throws(() => inlineScriptSources([{ name: 'a', html: '<a href="&#106;avascript:alert(1)">x</a>' }]), /javascript:/);
  assert.throws(() => inlineScriptSources([{ name: 'a', html: '<a href="&#x6a;avascript:alert(1)">x</a>' }]), /javascript:/);
  assert.throws(() => inlineScriptSources([{ name: 'a', html: '<a href="javascript&#58;alert(1)">x</a>' }]), /javascript:/);
  assert.throws(() => inlineScriptSources([{ name: 'a', html: '<a href="java\tscript:alert(1)">x</a>' }]), /javascript:/);
  assert.throws(() => inlineScriptSources([{ name: 'a', html: '<a href="java\nscript:alert(1)">x</a>' }]), /javascript:/);
  // Non-href URL attributes and srcdoc.
  assert.throws(() => inlineScriptSources([{ name: 'a', html: '<svg><a xlink:href="javascript:alert(1)"></a></svg>' }]), /javascript:/);
  assert.throws(() => inlineScriptSources([{ name: 'a', html: '<form action="javascript:alert(1)"></form>' }]), /javascript:/);
  assert.throws(() => inlineScriptSources([{ name: 'a', html: '<button formaction="javascript:alert(1)"></button>' }]), /javascript:/);
  assert.throws(() => inlineScriptSources([{ name: 'a', html: '<iframe srcdoc="<script>alert(1)</script>"></iframe>' }]), /srcdoc/);
  // HTML5 --!> comment close must not swallow following event handlers.
  assert.throws(
    () => inlineScriptSources([{ name: 'a', html: '<!-- a --!><button onclick="evil()">x</button><!-- b -->' }]),
    /event handler/,
  );
  // Attribute-embedded <script> must NOT be hashed into script-src.
  assert.deepEqual(inlineScriptSources([{ name: 'a', html: '<div title="<script>alert(1)</script>"></div>' }]), []);
  // Attribute-embedded <!-- must NOT hide following real script or onclick handler.
  assert.throws(
    () => inlineScriptSources([{ name: 'a', html: '<div title="<!--"></div><script>real()</script><button onclick="evil()"></button><!-- end -->' }]),
    /event handler/,
  );
  assert.deepEqual(
    inlineScriptSources([{ name: 'a', html: '<div title="<!--"></div><script>real()</script><!-- end -->' }]),
    [hash('real()')],
  );
  // HTML5 end tags with trailing garbage/attributes are still hashed.
  assert.deepEqual(inlineScriptSources([{ name: 'a', html: '<script>x()</script foo>' }]), [hash('x()')]);
  // MIME type with parameters is not executable under HTML5 essence matching, and SVG external script href is skipped.
  assert.deepEqual(inlineScriptSources([{ name: 'a', html: '<script type="text/javascript; charset=utf-8">x()</script>' }]), []);
  assert.deepEqual(inlineScriptSources([{ name: 'a', html: '<svg><script href="/a.js"></script></svg>' }]), []);
});

test('writeInlineScriptHashes avoids double-space on empty sources and enforces Cloudflare <2000 char line limit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csp-empty-'));
  await writeFile(join(dir, 'index.html'), '<p>no inline scripts</p>');
  await writeFile(
    join(dir, '_headers'),
    `/*\n  Content-Security-Policy: script-src 'self' ${TOKEN} https://static.cloudflareinsights.com; object-src 'none'\n`,
  );
  await writeInlineScriptHashes(dir);
  const written = await readFile(join(dir, '_headers'), 'utf8');
  assert.ok(written.includes("script-src 'self' https://static.cloudflareinsights.com;"), written);
  assert.ok(!written.includes("  https://"), written);

  // Exceeding Cloudflare's 2000-character _headers line limit must fail the build.
  const dirLong = await mkdtemp(join(tmpdir(), 'csp-long-'));
  const manyScripts = Array.from({ length: 40 }, (_, i) => `<script>window.__s=${i};</script>`).join('');
  await writeFile(join(dirLong, 'index.html'), manyScripts);
  await writeFile(
    join(dirLong, '_headers'),
    `/*\n  Content-Security-Policy: script-src 'self' ${TOKEN} https://static.cloudflareinsights.com; object-src 'none'\n`,
  );
  await assert.rejects(writeInlineScriptHashes(dirLong), /2000/);
});
