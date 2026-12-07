// node --test scripts/*.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildKineBenchTasks, scoredCheck } from '../src/data/kinebench.ts';

const SCRIPT = fileURLToPath(new URL('./kinebench.mjs', import.meta.url));
const DATA = fileURLToPath(new URL('../src/data/kinebench.json', import.meta.url));
const EPISODE = JSON.stringify({
  task: 'pick-named',
  seed: 0,
  instruction: 'Pick up the yellow block and hold it.',
  success: true,
  detail: 'holding the yellow block',
  robot_seconds: 15.8,
  calls: [{ tool: 'stand', t: 2.8, reply: 'Done: standing' }],
});
const NULL_EPISODE = EPISODE.replace('"success":true', '"success":false');

test('kinebench.mjs records tk1 40-char commit metadata when --commit is passed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-'));
  const oracle = join(dir, 'oracle.jsonl');
  const none = join(dir, 'null.jsonl');
  const out = join(dir, 'kinebench.json');
  const sha = '167fc7ea797dfa9ff0da4bd24c9c9eb73943a87b';
  await writeFile(oracle, `${EPISODE}\n`);
  await writeFile(none, `${NULL_EPISODE}\n`);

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
  await writeFile(none, `${NULL_EPISODE}\n`);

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
  await writeFile(none, `${NULL_EPISODE}\n`);

  execFileSync(process.execPath, [SCRIPT, oracle, none, '--repo', dir, '--out', out], { encoding: 'utf8' });
  const written = JSON.parse(await readFile(out, 'utf8'));
  assert.deepEqual(written.source, { repository: 'tk1', commit: sha });
});

test('kinebench.mjs requires provenance and rejects missing flag values or extra positional args', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-cli-'));
  const oracle = join(dir, 'oracle.jsonl');
  const none = join(dir, 'null.jsonl');
  const out = join(dir, 'kinebench.json');
  const sha = 'b'.repeat(40);
  await writeFile(oracle, `${EPISODE}\n`);
  await writeFile(none, `${NULL_EPISODE}\n`);

  // Neither --commit nor --repo must fail (provenance is required).
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--out', out], { stdio: 'pipe' }),
    /--repo|--commit|provenance/i,
  );
  // Missing value for --commit / --repo / --out must fail instead of silently dropping metadata.
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--out', out, '--commit'], { stdio: 'pipe' }),
    /missing value/i,
  );
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', '--out', out], { stdio: 'pipe' }),
    /missing value/i,
  );
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--out', out, '--repo'], { stdio: 'pipe' }),
    /missing value/i,
  );
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out'], { stdio: 'pipe' }),
    /missing value/i,
  );
  // Empty flag value must fail.
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', '', '--out', out], { stdio: 'pipe' }),
    /missing value/i,
  );
  // Extra positional argument must fail.
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, 'extra.jsonl', '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /usage|unexpected/i,
  );
  // Both --commit and --repo together must fail.
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--repo', dir, '--out', out], { stdio: 'pipe' }),
    /not both/i,
  );
});

test('scoredCheck derives Scored copy from episode data and rejects mismatched or unknown episodes', async () => {
  const bench = JSON.parse(await readFile(DATA, 'utf8'));
  const tasks = buildKineBenchTasks(bench.oracle);
  assert.deepEqual(
    tasks.map((t) => [t.id, t.check]),
    [
      ['pick-named', 'Is the yellow block held up?'],
      ['place-on-pad', 'Is the green bottle standing on the pad?'],
      ['count', 'Is the answer 2?'],
      ['nearest-hand', 'Is the object nearest the right hand held?'],
      ['sort-two', 'Is each block on the pad of its own colour?'],
      ['walk-to-ball', 'Did it stop within half a metre of the ball?'],
    ],
  );

  // Re-exported seed with a different target derives the updated Scored line automatically.
  assert.equal(
    scoredCheck({
      task: 'pick-named',
      instruction: 'Pick up the red block and hold it.',
      detail: 'holding the red block',
    }),
    'Is the red block held up?',
  );
  assert.equal(
    scoredCheck({
      task: 'count',
      instruction: 'How many green objects are on the table in front of you? Answer with finish, giving just the number.',
      detail: 'answered 3',
    }),
    'Is the answer 3?',
  );
  assert.equal(
    scoredCheck({
      task: 'nearest-hand',
      instruction: 'Pick up whichever object on the table is nearest your left hand, and hold it.',
      detail: 'holding the red can',
    }),
    'Is the object nearest the left hand held?',
  );

  // Contradictory instruction vs detail must throw (both directly and via kinebench.mjs CLI).
  assert.throws(
    () =>
      scoredCheck({
        task: 'pick-named',
        instruction: 'Pick up the red block and hold it.',
        detail: 'holding the yellow block',
      }),
    /does not match/i,
  );
  assert.throws(
    () => scoredCheck({ task: 'no-such-task', instruction: 'Do something.', detail: 'done' }),
    /unknown task/i,
  );

  const dir = await mkdtemp(join(tmpdir(), 'kb-mismatch-'));
  const oracle = join(dir, 'oracle.jsonl');
  const none = join(dir, 'null.jsonl');
  const out = join(dir, 'kinebench.json');
  await writeFile(oracle, `${EPISODE.replace('yellow block and hold', 'red block and hold')}\n`);
  await writeFile(none, `${NULL_EPISODE}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', 'c'.repeat(40), '--out', out], { stdio: 'pipe' }),
    /does not match/i,
  );
  assert.equal(existsSync(out), false);
});

test('kinebench.mjs rejects failed or empty oracle episodes without writing --out', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-fail-'));
  const oracle = join(dir, 'oracle.jsonl');
  const none = join(dir, 'null.jsonl');
  const out = join(dir, 'kinebench.json');
  const sha = 'd'.repeat(40);
  const failedOracle = JSON.stringify({
    task: 'pick-named',
    seed: 0,
    instruction: 'Pick up the yellow block and hold it.',
    success: false,
    detail: 'the yellow block is not held up',
    robot_seconds: 15.8,
    calls: [{ tool: 'stand', t: 2.8, reply: 'Done: standing' }],
  });
  await writeFile(oracle, `${failedOracle}\n`);
  await writeFile(none, `${NULL_EPISODE}\n`);

  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /oracle episode "pick-named" failed/,
  );
  assert.equal(existsSync(out), false);

  await writeFile(oracle, '\n');
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /no episodes/i,
  );
  assert.equal(existsSync(out), false);

  assert.throws(
    () =>
      buildKineBenchTasks([
        {
          task: 'pick-named',
          instruction: 'Pick up the yellow block and hold it.',
          detail: 'the yellow block is not held up',
          success: false,
        },
      ]),
    /oracle episode "pick-named" failed/,
  );
});

test('kinebench.mjs rejects empty, unscored, or incomplete null episodes without writing --out', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-null-'));
  const oracle = join(dir, 'oracle.jsonl');
  const none = join(dir, 'null.jsonl');
  const out = join(dir, 'kinebench.json');
  const sha = 'e'.repeat(40);
  const countEpisode = JSON.stringify({
    task: 'count',
    seed: 0,
    instruction: 'How many purple objects are on the table in front of you? Answer with finish, giving just the number.',
    success: true,
    detail: 'answered 2',
    robot_seconds: 0,
    calls: [{ tool: 'finish', t: 0, reply: 'finished' }],
  });
  await writeFile(oracle, `${EPISODE}\n${countEpisode}\n`);

  // Empty null.jsonl must fail without writing --out.
  await writeFile(none, '\n');
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /null episodes file contains no episodes/i,
  );
  assert.equal(existsSync(out), false);

  // Unscored null episode (missing boolean success) must fail without writing --out.
  const unscored = JSON.parse(EPISODE);
  delete unscored.success;
  await writeFile(none, `${JSON.stringify(unscored)}\n${countEpisode.replace('"success":true', '"success":false')}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /null episode "pick-named" is missing a boolean success score/i,
  );
  assert.equal(existsSync(out), false);

  // Missing oracle task in null.jsonl must fail without writing --out.
  await writeFile(none, `${NULL_EPISODE}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /null episodes file is missing task "count"/i,
  );
  assert.equal(existsSync(out), false);
});

test('kinebench.mjs rejects passing null episodes, duplicate task IDs, and oracle/null mismatches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-dup-'));
  const oracle = join(dir, 'oracle.jsonl');
  const none = join(dir, 'null.jsonl');
  const out = join(dir, 'kinebench.json');
  const sha = 'f'.repeat(40);
  const seed1Oracle = JSON.stringify({ ...JSON.parse(EPISODE), seed: 1 });
  const seed1Null = JSON.stringify({ ...JSON.parse(NULL_EPISODE), seed: 1 });

  // Passing oracle.jsonl as null.jsonl (success: true in null) must fail without writing --out.
  await writeFile(oracle, `${EPISODE}\n`);
  await writeFile(none, `${EPISODE}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /null episode "pick-named" unexpectedly succeeded/i,
  );
  assert.equal(existsSync(out), false);

  // Duplicate task IDs in oracle.jsonl (multi-seed run) must fail without writing --out.
  await writeFile(oracle, `${EPISODE}\n${seed1Oracle}\n`);
  await writeFile(none, `${NULL_EPISODE}\n${seed1Null}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /duplicate task "pick-named"/i,
  );
  assert.equal(existsSync(out), false);

  // Duplicate task IDs in null.jsonl must fail without writing --out.
  await writeFile(oracle, `${EPISODE}\n`);
  await writeFile(none, `${NULL_EPISODE}\n${seed1Null}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /duplicate task "pick-named"/i,
  );
  assert.equal(existsSync(out), false);

  // Seed or instruction mismatch between oracle and null must fail without writing --out.
  await writeFile(oracle, `${EPISODE}\n`);
  await writeFile(none, `${seed1Null}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /does not match oracle/i,
  );
  assert.equal(existsSync(out), false);

  // buildKineBenchTasks itself must also reject duplicate task IDs directly.
  const epObj = JSON.parse(EPISODE);
  assert.throws(() => buildKineBenchTasks([epObj, { ...epObj }]), /duplicate task/i);
});
