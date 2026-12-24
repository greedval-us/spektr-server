import type { PrioritySource, RequestPriority } from './types.ts';

export const priorityRank = Object.freeze({
  interactive: 3, live: 2, background: 1, recovery: 0.5, retry: 0,
} satisfies Record<RequestPriority, number>);

export function currentPriority(source: PrioritySource = 'background'): RequestPriority {
  if (typeof source !== 'function') return source;
  // A dynamic priority is a hint. Dispatch checks still decide eligibility.
  try { return source(); }
  catch { return 'background'; }
}

type Candidate = { probe: boolean; priority: PrioritySource };
const maxOvertakes = 4;
// Under sustained contention. Unused slots immediately serve other work.
const serviceOrder = [
  'live','background','live','recovery','live','retry','live','background','live','recovery',
  'live','background','live','background','live','retry','live','recovery','live','background',
] as const;

// Local and global queues each maintain their own fairness counter. A delayed
// account cannot use an overtake or block the oldest ready request.
export class RequestOrder {
  readonly #weighted: boolean;
  #slot = 0;

  constructor(weighted = false) { this.#weighted = weighted; }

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
      if (this.#weighted && eligible.length > 1 && !task.probe) this.#slot = (this.#slot + 1) % serviceOrder.length;
      return task;
    }
  }

  *#ranked<T extends Candidate>(eligible: T[]) {
    const probes: T[] = [];
    const groups: Record<RequestPriority, T[]> = { interactive: [], live: [], background: [], recovery: [], retry: [] };
    for (const task of eligible) {
      if (task.probe) {
        probes.push(task);
      } else {
        groups[currentPriority(task.priority)].push(task);
      }
    }
    if (this.#overtakes >= maxOvertakes && (!this.#weighted || groups.interactive.length || probes.length)) {
      yield* eligible;
      return;
    }
    if (!this.#lastWasProbe) yield* probes;
    yield* groups.interactive;
    const preferred = this.#weighted ? serviceOrder[this.#slot] : undefined;
    if (preferred) yield* groups[preferred];
    for (const key of ['live', 'background', 'recovery', 'retry'] as const) {
      if (key !== preferred) yield* groups[key];
    }
    if (this.#lastWasProbe) yield* probes;
  }
}
