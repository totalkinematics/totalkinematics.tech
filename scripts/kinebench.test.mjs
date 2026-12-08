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
  agent: 'oracle',
  instruction: 'Pick up the yellow block and hold it.',
  success: true,
  detail: 'holding the yellow block',
  robot_seconds: 15.8,
  calls: [{ tool: 'stand', t: 2.8, reply: 'Done: standing' }],
});
const NULL_EPISODE = EPISODE.replace('"agent":"oracle"', '"agent":"null"').replace('"success":true', '"success":false');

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
      success: true,
    }),
    'Is the red block held up?',
  );
  assert.equal(
    scoredCheck({
      task: 'count',
      instruction: 'How many green objects are on the table in front of you? Answer with finish, giving just the number.',
      detail: 'answered 3',
      success: true,
    }),
    'Is the answer 3?',
  );
  assert.equal(
    scoredCheck({
      task: 'nearest-hand',
      instruction: 'Pick up whichever object on the table is nearest your left hand, and hold it.',
      detail: 'holding the red can',
      success: true,
    }),
    'Is the object nearest the left hand held?',
  );
  assert.equal(
    scoredCheck({
      task: 'walk-and-pick',
      instruction: 'Walk up to the table, pick up the green bottle and hold it.',
      detail: 'holding the green bottle',
      success: true,
    }),
    'Is the green bottle held up while standing at the table?',
  );

  // Full 7-task set (committed 6 + walk-and-pick) builds cleanly.
  const sevenTasks = buildKineBenchTasks([
    ...bench.oracle,
    {
      task: 'walk-and-pick',
      instruction: 'Walk up to the table, pick up the green bottle and hold it.',
      detail: 'holding the green bottle',
      success: true,
    },
  ]);
  assert.equal(sevenTasks.length, 7);
  assert.deepEqual(sevenTasks.at(-1), {
    id: 'walk-and-pick',
    instruction: 'Walk up to the table, pick up the green bottle and hold it.',
    check: 'Is the green bottle held up while standing at the table?',
  });

  // Contradictory instruction vs detail must throw (both directly and via kinebench.mjs CLI).
  assert.throws(
    () =>
      scoredCheck({
        task: 'pick-named',
        instruction: 'Pick up the red block and hold it.',
        detail: 'holding the yellow block',
        success: true,
      }),
    /does not match/i,
  );
  assert.throws(
    () =>
      scoredCheck({
        task: 'walk-and-pick',
        instruction: 'Walk up to the table, pick up the green bottle and hold it.',
        detail: 'holding the yellow block',
        success: true,
      }),
    /does not match/i,
  );
  assert.throws(
    () =>
      scoredCheck({
        task: 'walk-and-pick',
        instruction: 'Pick up the green bottle and hold it.',
        detail: 'holding the green bottle',
        success: true,
      }),
    /unexpected instruction/i,
  );
  assert.throws(
    () => scoredCheck({ task: 'no-such-task', instruction: 'Do something.', detail: 'done', success: true }),
    /unknown task/i,
  );

  // Missing/null success, errored episodes, wrong agent, and non-finite numbers must throw in scoredCheck.
  assert.throws(
    () =>
      scoredCheck({
        task: 'pick-named',
        instruction: 'Pick up the red block and hold it.',
        detail: 'holding the red block',
      }),
    /boolean success/i,
  );
  assert.throws(
    () =>
      scoredCheck({
        task: 'pick-named',
        instruction: 'Pick up the red block and hold it.',
        detail: 'holding the red block',
        success: null,
      }),
    /boolean success/i,
  );
  assert.throws(
    () =>
      scoredCheck({
        task: 'pick-named',
        instruction: 'Pick up the red block and hold it.',
        detail: 'holding the red block',
        success: true,
        error: 'simulation diverged',
      }),
    /errored/i,
  );
  assert.throws(
    () =>
      scoredCheck({
        task: 'pick-named',
        instruction: 'Pick up the red block and hold it.',
        detail: 'holding the red block',
        success: true,
        agent: 'seer',
      }),
    /agent/i,
  );
  assert.throws(
    () =>
      scoredCheck({
        task: 'pick-named',
        instruction: 'Pick up the red block and hold it.',
        detail: 'holding the red block',
        success: true,
        robotSeconds: Number.POSITIVE_INFINITY,
      }),
    /finite/i,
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
    agent: 'oracle',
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
    agent: 'oracle',
    instruction: 'How many purple objects are on the table in front of you? Answer with finish, giving just the number.',
    success: true,
    detail: 'answered 2',
    robot_seconds: 0,
    calls: [{ tool: 'finish', t: 0, reply: 'finished' }],
  });
  const countNull = countEpisode.replace('"agent":"oracle"', '"agent":"null"').replace('"success":true', '"success":false');
  await writeFile(oracle, `${EPISODE}\n${countEpisode}\n`);

  // Empty null.jsonl must fail without writing --out.
  await writeFile(none, '\n');
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /null episodes file contains no episodes/i,
  );
  assert.equal(existsSync(out), false);

  // Unscored null episode (missing boolean success) must fail without writing --out.
  const unscored = JSON.parse(NULL_EPISODE);
  delete unscored.success;
  await writeFile(none, `${JSON.stringify(unscored)}\n${countNull}\n`);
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

  // Passing a null episode that unexpectedly succeeded must fail without writing --out.
  await writeFile(oracle, `${EPISODE}\n`);
  await writeFile(none, `${JSON.stringify({ ...JSON.parse(NULL_EPISODE), success: true })}\n`);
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

test('kinebench.mjs rejects errored episodes, wrong agents, non-finite numbers, and missing/null success, and accepts walk-and-pick', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-hard-'));
  const oracle = join(dir, 'oracle.jsonl');
  const none = join(dir, 'null.jsonl');
  const out = join(dir, 'kinebench.json');
  const sha = '1'.repeat(40);

  // Errored/diverged null episode must be rejected even though success is false.
  await writeFile(oracle, `${EPISODE}\n`);
  await writeFile(
    none,
    `${JSON.stringify({ ...JSON.parse(NULL_EPISODE), error: 'simulation diverged', detail: 'simulation diverged' })}\n`,
  );
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /errored/i,
  );
  assert.equal(existsSync(out), false);

  // Errored oracle episode must also be rejected even if success is true.
  await writeFile(oracle, `${JSON.stringify({ ...JSON.parse(EPISODE), error: 'daemon crash' })}\n`);
  await writeFile(none, `${NULL_EPISODE}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /errored/i,
  );
  assert.equal(existsSync(out), false);

  // Wrong or missing agent names must be rejected.
  await writeFile(oracle, `${JSON.stringify({ ...JSON.parse(EPISODE), agent: 'seer' })}\n`);
  await writeFile(none, `${NULL_EPISODE}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /expected agent "oracle"/i,
  );
  assert.equal(existsSync(out), false);

  await writeFile(oracle, `${EPISODE}\n`);
  await writeFile(none, `${EPISODE}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /expected agent "null"/i,
  );
  assert.equal(existsSync(out), false);

  const noAgent = JSON.parse(EPISODE);
  delete noAgent.agent;
  await writeFile(oracle, `${JSON.stringify(noAgent)}\n`);
  await writeFile(none, `${NULL_EPISODE}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /expected agent "oracle"/i,
  );
  assert.equal(existsSync(out), false);

  // Missing/null success on oracle must be rejected.
  await writeFile(oracle, `${JSON.stringify({ ...JSON.parse(EPISODE), success: null })}\n`);
  await writeFile(none, `${NULL_EPISODE}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /boolean success/i,
  );
  assert.equal(existsSync(out), false);

  // Overflow literal (1e999 -> Infinity) must be rejected instead of serializing as null.
  await writeFile(oracle, `${EPISODE.replace('"robot_seconds":15.8', '"robot_seconds":1e999')}\n`);
  await writeFile(none, `${NULL_EPISODE}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /finite/i,
  );
  assert.equal(existsSync(out), false);

  // Overflow literal in call timestamp must be rejected.
  await writeFile(oracle, `${EPISODE.replace('"t":2.8', '"t":1e999')}\n`);
  await writeFile(none, `${NULL_EPISODE}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /finite/i,
  );
  assert.equal(existsSync(out), false);

  // Missing calls array must be rejected cleanly.
  const noCalls = JSON.parse(EPISODE);
  delete noCalls.calls;
  await writeFile(oracle, `${JSON.stringify(noCalls)}\n`);
  await writeFile(none, `${NULL_EPISODE}\n`);
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { stdio: 'pipe' }),
    /calls/i,
  );
  assert.equal(existsSync(out), false);

  // walk-and-pick round-trips cleanly through kinebench.mjs.
  const walkAndPickOracle = JSON.stringify({
    task: 'walk-and-pick',
    seed: 0,
    agent: 'oracle',
    instruction: 'Walk up to the table, pick up the green bottle and hold it.',
    success: true,
    detail: 'holding the green bottle',
    robot_seconds: 31.4,
    calls: [{ tool: 'stand', t: 2.8, reply: 'Done: standing' }],
  });
  const walkAndPickNull = walkAndPickOracle
    .replace('"agent":"oracle"', '"agent":"null"')
    .replace('"success":true', '"success":false')
    .replace('"holding the green bottle"', '"the green bottle is not held up"');
  await writeFile(oracle, `${EPISODE}\n${walkAndPickOracle}\n`);
  await writeFile(none, `${NULL_EPISODE}\n${walkAndPickNull}\n`);
  execFileSync(process.execPath, [SCRIPT, oracle, none, '--commit', sha, '--out', out], { encoding: 'utf8' });
  const written = JSON.parse(await readFile(out, 'utf8'));
  assert.equal(written.oracle.length, 2);
  assert.equal(written.oracle[1].task, 'walk-and-pick');
});
