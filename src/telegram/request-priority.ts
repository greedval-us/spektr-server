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

  take<T extends Candidate>(waiting: T[], ready: (item: T) => boolean = () => true) {
    // Dynamic priorities may synchronously cancel other queued requests.
    // Rank a stable snapshot, then remove the winner by identity.
    while (waiting.length) {
      let oldest: T | undefined, best: T | undefined;
      let rank = -1;
      for (const task of waiting.slice()) {
        if (!ready(task)) continue;
        oldest ??= task;
        if (this.#overtakes >= maxOvertakes) break;
        if (task.probe) {
          if (!this.#lastWasProbe) { best = task; break; }
          continue;
        }
        const score = priorityRank[currentPriority(task.priority)];
        if (score > rank) { rank = score; best = task; }
      }
      const winner = best ?? oldest;
      if (!winner) return;
      const index = waiting.indexOf(winner);
      if (index < 0) continue;
      waiting.splice(index, 1);
      this.#overtakes = winner === oldest ? 0 : this.#overtakes + 1;
      this.#lastWasProbe = winner.probe;
      return winner;
    }
  }
}
