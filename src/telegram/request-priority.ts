import type { PrioritySource, RequestPriority } from './types.ts';

export const priorityRank = Object.freeze({
  interactive: 3, live: 2, background: 1, retry: 0,
} satisfies Record<RequestPriority, number>);

export function currentPriority(source: PrioritySource = 'background'): RequestPriority {
  return typeof source === 'function' ? source() : source;
}

type Candidate = { probe: boolean; priority: PrioritySource };
const maxOvertakes = 4;

// Local and global queues each maintain their own fairness counter. A delayed
// account cannot use an overtake or block the oldest ready request.
export class RequestOrder {
  #lastWasProbe = false;
  #overtakes = 0;

  take<T extends Candidate>(waiting: T[], ready: (item: T) => boolean = () => true) {
    let oldest = -1, best = -1, rank = -1;
    for (const [index, task] of waiting.entries()) {
      if (!ready(task)) continue;
      if (oldest === -1) oldest = index;
      if (this.#overtakes >= maxOvertakes) break;
      if (task.probe) {
        if (!this.#lastWasProbe) { best = index; break; }
        continue;
      }
      const score = priorityRank[currentPriority(task.priority)];
      if (score > rank) { rank = score; best = index; }
    }
    if (oldest === -1) return;
    const index = best === -1 ? oldest : best;
    const [task] = waiting.splice(index, 1);
    this.#overtakes = index === oldest ? 0 : this.#overtakes + 1;
    this.#lastWasProbe = !!task?.probe;
    return task;
  }
}
