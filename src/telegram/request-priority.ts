import type { PrioritySource, RequestPriority } from './types.ts';

export const priorityRank = Object.freeze({
  interactive: 3, live: 2, fresh: 2, join: 0, messages: 2, maintenance: 0.25, background: 1, recovery: 0.5, retry: 0,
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

const shares = { fresh: 30, messages: 25, recovery: 12, live: 10, retry: 8, background: 8, maintenance: 5, join: 2 };
const urgentShares = { fresh: 45, messages: 25, recovery: 7, live: 10, retry: 5, background: 3, maintenance: 3, join: 2 };
const restartShares = { fresh: 65, messages: 20, recovery: 5, live: 5, retry: 2, background: 1, maintenance: 1, join: 1 };
type Lane = keyof typeof shares;
const lanes = Object.keys(shares) as Lane[];

// Smooth weighted round robin. Build once, so dispatch remains O(number of waiters).
function serviceCycle(weights: typeof shares) {
  const debt = new Map<Lane,number>();
  const total = Object.values(weights).reduce((sum,n) => sum + n,0);
  return Array.from({ length: total }, () => {
    for (const lane of lanes) debt.set(lane, (debt.get(lane) ?? 0) + weights[lane]);
    const best = lanes.reduce((a,b) => debt.get(a)! >= debt.get(b)! ? a : b);
    debt.set(best,debt.get(best)! - total);
    return best;
  });
}
const serviceOrder = serviceCycle(shares);
const urgentOrder = serviceCycle(urgentShares);
const restartOrder = serviceCycle(restartShares);

// Local and global queues each maintain their own fairness counter. A delayed
// account cannot use an overtake or block the oldest ready request.
export class RequestOrder {
  readonly #weighted: boolean;
  #slot = 0;

  readonly #now: () => number;
  #freshSince: number | undefined;
  #recoverySince: number | undefined;
  #messagesSince: number | undefined;
  #urgent = false;
  #restarting = false;
  readonly #startupUntil: number;

  constructor(weighted = false, now = () => performance.now(), startupMs = 0) {
    this.#weighted = weighted;
    this.#now = now;
    this.#startupUntil = now() + startupMs;
  }

  // Change weights only on cycle boundaries so bursts cannot consume another
  // lane's reservation. Restore the recovery share under sustained contention.
  #preferred(fresh: boolean, recovery: boolean, messages: boolean) {
    if (!this.#weighted) return;
    const now = this.#now();
    this.#freshSince = fresh ? this.#freshSince ?? now : undefined;
    this.#recoverySince = recovery ? this.#recoverySince ?? now : undefined;
    this.#messagesSince = messages ? this.#messagesSince ?? now : undefined;
    if (!this.#slot) {
      this.#restarting = fresh && now < this.#startupUntil &&
        (this.#messagesSince === undefined || now - this.#messagesSince < 60000) &&
        (this.#recoverySince === undefined || now - this.#recoverySince < 120000);
      this.#urgent = this.#freshSince !== undefined && now - this.#freshSince >= 60000 &&
        (this.#recoverySince === undefined || now - this.#recoverySince < 120000);
    }
    return (this.#restarting ? restartOrder : this.#urgent ? urgentOrder : serviceOrder)[this.#slot];
  }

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
    const groups: Record<RequestPriority, T[]> = { interactive: [], live: [], fresh: [], join: [], messages: [], maintenance: [], background: [], recovery: [], retry: [] };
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
    const preferred = this.#preferred(groups.fresh.length > 0, groups.recovery.length > 0, groups.messages.length > 0);
    if (preferred) yield* groups[preferred];
    // Lend idle slots without moving another class's reservation.
    if (preferred === 'messages') yield* groups.background;
    if (preferred === 'maintenance') yield* groups.retry;
    // Discover changed dialogs sooner when no join is ready.
    if (preferred === 'join') yield* groups.maintenance;
    for (const key of ['live','fresh','messages','background','recovery','maintenance','retry','join'] as const) {
      if (key !== preferred) yield* groups[key];
    }
    if (this.#lastWasProbe) yield* probes;
  }
}
