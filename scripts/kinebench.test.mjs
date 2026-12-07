// node --test scripts/*.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./kinebench.mjs', import.meta.url));
const EPISODE = JSON.stringify({
  task: 'pick-named',
  seed: 0,
  instruction: 'Pick up the yellow block and hold it.',
  success: true,
  detail: 'holding the yellow block',
  robot_seconds: 15.8,
  calls: [{ tool: 'stand', t: 2.8, reply: 'Done: standing' }],
});

test('kinebench.mjs records tk1 40-char commit metadata when --commit is passed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-'));
  const oracle = join(dir, 'oracle.jsonl');
  const none = join(dir, 'null.jsonl');
  const out = join(dir, 'kinebench.json');
  const sha = '167fc7ea797dfa9ff0da4bd24c9c9eb73943a87b';
  await writeFile(oracle, `${EPISODE}\n`);
  await writeFile(none, `${EPISODE.replace('"success":true', '"success":false')}\n`);

  execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { encoding: 'utf8' });
  const written = JSON.parse(await readFile(out, 'utf8'));
  assert.deepEqual(written.source, { repository: 'tk1', commit: sha });
  assert.equal(written.oracle.length, 1);
  assert.equal(written.null.length, 1);
  assert.equal(written.oracle[0].robotSeconds, 15.8);
});

test('kinebench.mjs rejects short commit SHAs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-'));
  const oracle = join(dir, 'oracle.jsonl');
  const none = join(dir, 'null.jsonl');
  const out = join(dir, 'kinebench.json');
  await writeFile(oracle, `${EPISODE}\n`);
  await writeFile(none, `${EPISODE}\n`);

  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', '167fc7e', '--out', out], { stdio: 'pipe' }),
    /40-character|commit/i,
  );
});

test('kinebench.mjs reads 40-char SNAPSHOT_SHA from --repo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-repo-'));
  const oracle = join(dir, 'oracle.jsonl');
  const none = join(dir, 'null.jsonl');
  const out = join(dir, 'kinebench.json');
  const sha = 'a'.repeat(40);
  await writeFile(join(dir, 'SNAPSHOT_SHA'), `${sha}\n`);
  await writeFile(oracle, `${EPISODE}\n`);
  await writeFile(none, `${EPISODE}\n`);

  execFileSync(process.execPath, [SCRIPT, oracle, none, '--repo', dir, '--out', out], { encoding: 'utf8' });
  const written = JSON.parse(await readFile(out, 'utf8'));
  assert.deepEqual(written.source, { repository: 'tk1', commit: sha });
});
