// Episode traces for the KineBench figure from `python -m kinebench run` output:
// node scripts/kinebench.mjs <oracle episodes.jsonl> <null episodes.jsonl> (--repo <robot> | --commit <40-hex-sha>) [--out <path>]
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildKineBenchTasks } from '../src/data/kinebench.ts';

const FULL_SHA = /^[0-9a-f]{40}$/;
const USAGE =
  'usage: node scripts/kinebench.mjs <oracle.jsonl> <null.jsonl> (--repo <robot> | --commit <40-hex-sha>) [--out <path>]';

function resolveCommit({ commit, repo }) {
  if (commit && repo) throw new Error('pass either --commit or --repo, not both');
  if (!commit && !repo) throw new Error(`pass --repo <robot> or --commit <40-hex-sha> to record provenance\n${USAGE}`);
  let sha = commit;
  if (repo) {
    const snapshot = join(repo, 'SNAPSHOT_SHA');
    sha = existsSync(snapshot)
      ? readFileSync(snapshot, 'utf8').trim()
      : execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  }
  if (!FULL_SHA.test(sha)) {
    throw new Error(`expected a 40-character lowercase hex commit SHA, got ${JSON.stringify(sha)}`);
  }
  return sha;
}

function nextValue(argv, index, flag) {
  if (index + 1 >= argv.length) throw new Error(`missing value for ${flag}`);
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`missing value for ${flag}`);
  return value;
}

function parseArgs(argv) {
  const positional = [];
  let commit;
  let repo;
  let out = fileURLToPath(new URL('../src/data/kinebench.json', import.meta.url));
  let outSeen = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--commit') {
      if (commit !== undefined) throw new Error('duplicate option: --commit');
      commit = nextValue(argv, i++, arg);
    } else if (arg === '--repo') {
      if (repo !== undefined) throw new Error('duplicate option: --repo');
      repo = nextValue(argv, i++, arg);
    } else if (arg === '--out') {
      if (outSeen) throw new Error('duplicate option: --out');
      outSeen = true;
      out = nextValue(argv, i++, arg);
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 2) {
    throw new Error(`${positional.length > 2 ? `unexpected argument: ${positional[2]}\n` : ''}${USAGE}`);
  }
  const [oracle, none] = positional;
  return { oracle, none, commit: resolveCommit({ commit, repo }), out };
}

const read = (path) =>
  readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
    .map((e) => ({
      task: e.task,
      seed: e.seed,
      instruction: e.instruction,
      success: e.success,
      detail: e.detail,
      robotSeconds: e.robot_seconds,
      calls: e.calls.map((c) => ({ tool: c.tool, t: c.t, reply: c.reply })),
    }));

const { oracle, none, commit, out: outPath } = parseArgs(process.argv.slice(2));
const episodes = { oracle: read(oracle), null: read(none) };
if (episodes.oracle.length === 0) {
  throw new Error('oracle episodes file contains no episodes');
}
if (episodes.null.length === 0) {
  throw new Error('null episodes file contains no episodes');
}
for (const ep of episodes.oracle) {
  if (ep.success !== true) {
    throw new Error(`oracle episode "${ep.task}" failed: ${ep.detail} (the task is broken upstream; see docs/kinebench.md)`);
  }
}
const nullTasks = new Set();
for (const ep of episodes.null) {
  if (typeof ep.success !== 'boolean') {
    throw new Error(`null episode "${ep.task}" is missing a boolean success score`);
  }
  nullTasks.add(ep.task);
}
for (const ep of episodes.oracle) {
  if (!nullTasks.has(ep.task)) {
    throw new Error(`null episodes file is missing task "${ep.task}"`);
  }
}
buildKineBenchTasks(episodes.oracle);
const data = { source: { repository: 'tk1', commit }, ...episodes };
writeFileSync(outPath, `${JSON.stringify(data, null, 1)}\n`);
console.log(Object.entries(episodes).map(([k, v]) => `${k}: ${v.filter((e) => e.success).length}/${v.length} pass`).join(', '));
