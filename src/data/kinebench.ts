export const KINEBENCH_TASKS = [
  'pick-named',
  'place-on-pad',
  'count',
  'nearest-hand',
  'sort-two',
  'walk-to-ball',
  'walk-and-pick',
] as const;

export interface KineBenchEpisode {
  task: string;
  instruction: string;
  detail: string;
  success: boolean;
  seed?: number;
  agent?: string;
  error?: string | null;
  stop?: string;
  robotSeconds?: number;
  calls?: readonly { tool: string; t: number; reply: string }[];
}

export interface KineBenchTaskCard {
  id: string;
  instruction: string;
  check: string;
}

/**
 * Derive and cross-check the card's "Scored" question directly from an oracle episode's instruction and detail.
 * Throws if an unknown task appears, if the episode errored/diverged or has invalid fields, or if the episode's
 * instruction and oracle detail disagree, so the site copy can never silently drift from kinebench.json.
 */
export function scoredCheck(episode: KineBenchEpisode): string {
  const { task, instruction, detail, success, error, stop, agent, robotSeconds, seed, calls } = episode;
  if (error != null || stop === 'error') {
    throw new Error(`oracle episode "${task}" errored: ${error ?? stop} (unscored upstream; re-run it)`);
  }
  if (agent !== undefined && agent !== 'oracle') {
    throw new Error(`oracle episode "${task}" has unexpected agent ${JSON.stringify(agent)}`);
  }
  if (typeof success !== 'boolean') {
    throw new Error(`oracle episode "${task}" is missing a boolean success score`);
  }
  if (success !== true) {
    throw new Error(`oracle episode "${task}" failed: ${detail} (the task is broken upstream; see docs/kinebench.md)`);
  }
  if (seed !== undefined && (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0)) {
    throw new Error(`oracle episode "${task}" has invalid seed ${JSON.stringify(seed)}`);
  }
  if (robotSeconds !== undefined && (typeof robotSeconds !== 'number' || !Number.isFinite(robotSeconds) || robotSeconds < 0)) {
    throw new Error(`oracle episode "${task}" has non-finite robotSeconds ${JSON.stringify(robotSeconds)}`);
  }
  if (calls !== undefined) {
    if (!Array.isArray(calls)) {
      throw new Error(`oracle episode "${task}" has non-array calls`);
    }
    for (const c of calls) {
      if (typeof c?.t !== 'number' || !Number.isFinite(c.t) || c.t < 0) {
        throw new Error(`oracle episode "${task}" has non-finite call timestamp ${JSON.stringify(c?.t)}`);
      }
    }
  }
  switch (task) {
    case 'pick-named': {
      const m = /^Pick up the (.+?) and hold it\.$/.exec(instruction);
      if (!m) throw new Error(`kinebench "${task}": unexpected instruction ${JSON.stringify(instruction)}`);
      const target = m[1];
      if (detail !== `holding the ${target}`) {
        throw new Error(`kinebench "${task}": detail ${JSON.stringify(detail)} does not match instruction target ${JSON.stringify(target)}`);
      }
      return `Is the ${target} held up?`;
    }
    case 'place-on-pad': {
      const m = /^Put the (.+?) on the .+ pad, standing up\.$/.exec(instruction);
      if (!m) throw new Error(`kinebench "${task}": unexpected instruction ${JSON.stringify(instruction)}`);
      const item = m[1];
      if (detail !== `the ${item} stands on the pad`) {
        throw new Error(`kinebench "${task}": detail ${JSON.stringify(detail)} does not match instruction item ${JSON.stringify(item)}`);
      }
      return `Is the ${item} standing on the pad?`;
    }
    case 'count': {
      if (!/^How many \w+ objects are on the table\b/.test(instruction)) {
        throw new Error(`kinebench "${task}": unexpected instruction ${JSON.stringify(instruction)}`);
      }
      const m = /^answered (\d+)$/.exec(detail);
      if (!m) throw new Error(`kinebench "${task}": unexpected detail ${JSON.stringify(detail)}`);
      const count = Number(m[1]);
      if (!Number.isInteger(count) || count < 1) {
        throw new Error(`kinebench "${task}": invalid answered count ${JSON.stringify(detail)}`);
      }
      return `Is the answer ${m[1]}?`;
    }
    case 'nearest-hand': {
      const m = /\bnearest your (left|right) hand\b/.exec(instruction);
      if (!m) throw new Error(`kinebench "${task}": unexpected instruction ${JSON.stringify(instruction)}`);
      if (!/^holding the .+$/.test(detail)) {
        throw new Error(`kinebench "${task}": unexpected detail ${JSON.stringify(detail)}`);
      }
      return `Is the object nearest the ${m[1]} hand held?`;
    }
    case 'sort-two': {
      const m = /^Put each block on the pad of its own colour: the (\w+) block on the \1 pad and the (\w+) block on the \2 pad\.$/.exec(
        instruction,
      );
      if (!m) throw new Error(`kinebench "${task}": unexpected instruction ${JSON.stringify(instruction)}`);
      if (detail !== `on their pads: ${m[1]} block, ${m[2]} block`) {
        throw new Error(`kinebench "${task}": detail ${JSON.stringify(detail)} does not match blocks ${m[1]}, ${m[2]}`);
      }
      return 'Is each block on the pad of its own colour?';
    }
    case 'walk-to-ball': {
      if (!/^Walk over to the \w+ ball and stop within half a metre of it\.$/.test(instruction)) {
        throw new Error(`kinebench "${task}": unexpected instruction ${JSON.stringify(instruction)}`);
      }
      const m = /^stopped (\d+\.\d+) m from the ball's centre$/.exec(detail);
      if (!m) {
        throw new Error(`kinebench "${task}": unexpected detail ${JSON.stringify(detail)}`);
      }
      const gap = Number(m[1]);
      if (!Number.isFinite(gap) || gap < 0 || gap >= 0.56) {
        throw new Error(`kinebench "${task}": stop distance ${m[1]} m exceeds passing threshold`);
      }
      return 'Did it stop within half a metre of the ball?';
    }
    case 'walk-and-pick': {
      const m = /^Walk up to the table, pick up the (.+?) and hold it\.$/.exec(instruction);
      if (!m) throw new Error(`kinebench "${task}": unexpected instruction ${JSON.stringify(instruction)}`);
      const target = m[1];
      if (detail !== `holding the ${target}`) {
        throw new Error(`kinebench "${task}": detail ${JSON.stringify(detail)} does not match instruction target ${JSON.stringify(target)}`);
      }
      return `Is the ${target} held up while standing at the table?`;
    }
    default:
      throw new Error(`kinebench: unknown task ${JSON.stringify(task)}`);
  }
}

export function buildKineBenchTasks(episodes: readonly KineBenchEpisode[]): KineBenchTaskCard[] {
  const seen = new Set<string>();
  return episodes.map((e) => {
    if (seen.has(e.task)) {
      throw new Error(`kinebench: duplicate task ${JSON.stringify(e.task)}`);
    }
    seen.add(e.task);
    return {
      id: e.task,
      instruction: e.instruction.split(' Answer with')[0],
      check: scoredCheck(e),
    };
  });
}
