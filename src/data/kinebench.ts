export interface KineBenchEpisode {
  task: string;
  instruction: string;
  detail: string;
  success?: boolean;
}

export interface KineBenchTaskCard {
  id: string;
  instruction: string;
  check: string;
}

/**
 * Derive and cross-check the card's "Scored" question directly from an oracle episode's instruction and detail.
 * Throws if an unknown task appears or if the episode's instruction and oracle detail disagree, so the site copy
 * can never silently drift from kinebench.json after a seed or task change.
 */
export function scoredCheck(episode: KineBenchEpisode): string {
  const { task, instruction, detail, success } = episode;
  if (success === false) {
    throw new Error(`oracle episode "${task}" failed: ${detail} (the task is broken upstream; see docs/kinebench.md)`);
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
      if (!/^stopped \d+\.\d+ m from the ball's centre$/.test(detail)) {
        throw new Error(`kinebench "${task}": unexpected detail ${JSON.stringify(detail)}`);
      }
      return 'Did it stop within half a metre of the ball?';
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
