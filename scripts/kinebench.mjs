// Episode traces for the KineBench figure from `tkbench run` output:
// node scripts/kinebench.mjs <oracle episodes.jsonl> <null episodes.jsonl>
import { readFileSync, writeFileSync } from 'node:fs';

const [oracle, none] = process.argv.slice(2);
if (!oracle || !none) throw new Error('usage: node scripts/kinebench.mjs <oracle.jsonl> <null.jsonl>');

const read = (path) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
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

const out = { oracle: read(oracle), null: read(none) };
writeFileSync(new URL('../src/data/kinebench.json', import.meta.url), JSON.stringify(out, null, 1));
console.log(Object.entries(out).map(([k, v]) => `${k}: ${v.filter((e) => e.success).length}/${v.length} pass`).join(', '));
