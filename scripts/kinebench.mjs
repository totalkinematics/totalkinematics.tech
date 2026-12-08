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

function read(path, expectedAgent) {
  const lines = readFileSync(path, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^[ \t]*$/.test(line)) continue;
    const lineno = i + 1;
    let e;
    try {
      e = JSON.parse(line);
    } catch (err) {
      throw new Error(`${path}:${lineno}: invalid JSON: ${err.message}`);
    }
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      throw new Error(`${path}:${lineno}: expected JSON object record`);
    }
    if (typeof e.task !== 'string' || !e.task) {
      throw new Error(`${path}:${lineno}: missing non-empty task id`);
    }
    if (e.agent !== expectedAgent) {
      throw new Error(`${path}:${lineno}: expected agent "${expectedAgent}", got ${JSON.stringify(e.agent)}`);
    }
    if (e.error != null || e.stop === 'error') {
      throw new Error(
        `${path}:${lineno}: ${expectedAgent} episode "${e.task}" errored (${e.error ?? e.stop}); upstream leaves it unscored, re-run it`,
      );
    }
    if (typeof e.seed !== 'number' || !Number.isInteger(e.seed) || e.seed < 0) {
      throw new Error(`${path}:${lineno}: ${expectedAgent} episode "${e.task}" has invalid integer seed ${JSON.stringify(e.seed)}`);
    }
    if (typeof e.instruction !== 'string' || !e.instruction) {
      throw new Error(`${path}:${lineno}: ${expectedAgent} episode "${e.task}" has missing instruction`);
    }
    if (typeof e.detail !== 'string') {
      throw new Error(`${path}:${lineno}: ${expectedAgent} episode "${e.task}" has non-string detail`);
    }
    if (typeof e.success !== 'boolean') {
      throw new Error(`${path}:${lineno}: ${expectedAgent} episode "${e.task}" is missing a boolean success score`);
    }
    if (typeof e.robot_seconds !== 'number' || !Number.isFinite(e.robot_seconds) || e.robot_seconds < 0) {
      throw new Error(
        `${path}:${lineno}: ${expectedAgent} episode "${e.task}" has non-finite robot_seconds ${JSON.stringify(e.robot_seconds)}`,
      );
    }
    if (!Array.isArray(e.calls)) {
      throw new Error(`${path}:${lineno}: ${expectedAgent} episode "${e.task}" is missing a calls array`);
    }
    const calls = e.calls.map((c, idx) => {
      if (!c || typeof c !== 'object' || Array.isArray(c)) {
        throw new Error(`${path}:${lineno}: ${expectedAgent} episode "${e.task}" call #${idx} is not an object`);
      }
      if (typeof c.tool !== 'string' || !c.tool) {
        throw new Error(`${path}:${lineno}: ${expectedAgent} episode "${e.task}" call #${idx} has invalid tool`);
      }
      if (typeof c.t !== 'number' || !Number.isFinite(c.t) || c.t < 0) {
        throw new Error(
          `${path}:${lineno}: ${expectedAgent} episode "${e.task}" call #${idx} has non-finite timestamp ${JSON.stringify(c.t)}`,
        );
      }
      if (typeof c.reply !== 'string') {
        throw new Error(`${path}:${lineno}: ${expectedAgent} episode "${e.task}" call #${idx} has non-string reply`);
      }
      return { tool: c.tool, t: c.t, reply: c.reply };
    });
    out.push({
      task: e.task,
      seed: e.seed,
      instruction: e.instruction,
      success: e.success,
      detail: e.detail,
      robotSeconds: e.robot_seconds,
      calls,
    });
  }
  return out;
}

const { oracle, none, commit, out: outPath } = parseArgs(process.argv.slice(2));
const episodes = { oracle: read(oracle, 'oracle'), null: read(none, 'null') };
if (episodes.oracle.length === 0) {
  throw new Error('oracle episodes file contains no episodes');
}
if (episodes.null.length === 0) {
  throw new Error('null episodes file contains no episodes');
}
const oracleTasks = new Set();
for (const ep of episodes.oracle) {
  if (ep.success !== true) {
    throw new Error(`oracle episode "${ep.task}" failed: ${ep.detail} (the task is broken upstream; see docs/kinebench.md)`);
  }
  if (oracleTasks.has(ep.task)) {
    throw new Error(`oracle episodes file contains duplicate task "${ep.task}"`);
  }
  oracleTasks.add(ep.task);
}
buildKineBenchTasks(episodes.oracle);
const nullTasks = new Set();
for (const ep of episodes.null) {
  if (typeof ep.success !== 'boolean') {
    throw new Error(`null episode "${ep.task}" is missing a boolean success score`);
  }
  if (ep.success !== false) {
    throw new Error(`null episode "${ep.task}" unexpectedly succeeded: ${ep.detail}`);
  }
  if (nullTasks.has(ep.task)) {
    throw new Error(`null episodes file contains duplicate task "${ep.task}"`);
  }
  nullTasks.add(ep.task);
}
for (const ep of episodes.oracle) {
  if (!nullTasks.has(ep.task)) {
    throw new Error(`null episodes file is missing task "${ep.task}"`);
  }
}
for (const ep of episodes.null) {
  if (!oracleTasks.has(ep.task)) {
    throw new Error(`null episodes file contains unexpected task "${ep.task}"`);
  }
}
if (episodes.null.length !== episodes.oracle.length) {
  throw new Error(`null episodes count (${episodes.null.length}) does not match oracle (${episodes.oracle.length})`);
}
for (let i = 0; i < episodes.oracle.length; i++) {
  const o = episodes.oracle[i];
  const n = episodes.null[i];
  if (n.task !== o.task || n.seed !== o.seed || n.instruction !== o.instruction) {
    throw new Error(
      `null episode #${i} (${n.task}, seed ${n.seed}) does not match oracle (${o.task}, seed ${o.seed})`,
    );
  }
}
const data = { source: { repository: 'tk1', commit }, ...episodes };
writeFileSync(outPath, `${JSON.stringify(data, null, 1)}\n`);
console.log(Object.entries(episodes).map(([k, v]) => `${k}: ${v.filter((e) => e.success).length}/${v.length} pass`).join(', '));
