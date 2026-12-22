import type { PrioritySource, RequestPriority } from './types.ts';

export const priorityRank = Object.freeze({
  interactive: 3, live: 2, background: 1, retry: 0,
} satisfies Record<RequestPriority, number>);

export function currentPriority(source: PrioritySource = 'background'): RequestPriority {
  if (typeof source !== 'function') return source;
  // A dynamic priority is a hint. Dispatch checks still decide eligibility.
  try { return source(); }
  catch { return 'background'; }
}

type Candidate = { probe: boolean; priority: PrioritySource };
const maxOvertakes = 4;

// Local and global queues each maintain their own fairness counter. A delayed
// account cannot use an overtake or block the oldest ready request.
export class RequestOrder {
  #lastWasProbe = false;
  #overtakes = 0;

  // Rank a stable snapshot once. A rejected dispatch guard must not charge
  // an overtake, nor force every remaining account to recompute its priority.
  take<T extends Candidate>(waiting: Set<T>, ready: (item: T) => boolean, accept?: (item: T) => boolean) {
    const eligible: T[] = [];
    for (const item of waiting) if (ready(item)) eligible.push(item);
    if (!eligible.length) return;
    let head = 0;
    for (const task of this.#ranked(eligible)) {
      while (head < eligible.length && !waiting.has(eligible[head]!)) head++;
      if (!waiting.delete(task) || (accept && !accept(task))) continue;
      this.#overtakes = task === eligible[head] ? 0 : this.#overtakes + 1;
      this.#lastWasProbe = task.probe;
      return task;
    }
  }

  *#ranked<T extends Candidate>(eligible: T[]) {
    if (this.#overtakes >= maxOvertakes) {
      yield* eligible;
      return;
    }
    const probes: T[] = [];
    const groups: Record<RequestPriority, T[]> = { interactive: [], live: [], background: [], retry: [] };
    for (const task of eligible) {
      if (task.probe) {
        if (this.#lastWasProbe) probes.push(task);
        else yield task;
      } else {
        groups[currentPriority(task.priority)].push(task);
      }
    }
    yield* groups.interactive;
    yield* groups.live;
    yield* groups.background;
    yield* groups.retry;
    yield* probes;
  }
}
