import { discussionSchedule } from '../../../config/telegram.js';

type Check = { step: number; until: number; linkedId: string | undefined };

// Per connection. Only a complete, empty read may extend a quiet interval.
// The previous sweep is discarded even if a budget cut the next one short.
export class IdleChecks {
  readonly #intervals: readonly number[];
  readonly #now: () => number;
  #versions = new Map<string, string>();
  #previous = new Map<string, Check>();
  #current = new Map<string, Check>();

  constructor(intervals: readonly number[], now = () => performance.now()) {
    this.#intervals = intervals;
    this.#now = now;
  }

  changed(id: string) { this.#versions.delete(id); }

  begin(versions: Map<string, string>, requested: ReadonlySet<string>) {
    const unchanged = (id: string) => !requested.has(id) && versions.has(id) &&
      versions.get(id) === this.#versions.get(id);
    this.#previous = this.#current;
    this.#current = new Map();
    for (const [id, check] of this.#previous) {
      if (!unchanged(id) || (check.linkedId && !unchanged(check.linkedId))) this.#previous.delete(id);
    }
    this.#versions = versions;
  }

  skip(id: string) {
    const check = this.#previous.get(id);
    if (!check || this.#now() >= check.until || !this.#versions.has(id) ||
      (check.linkedId && !this.#versions.has(check.linkedId))) return false;
    this.#current.set(id, check);
    return true;
  }

  empty(id: string, linkedId?: string) {
    if (!this.#versions.has(id) || (linkedId && !this.#versions.has(linkedId))) return;
    const prior = this.#previous.get(id);
    const intervals = linkedId ? discussionSchedule.quietIntervalsMs : this.#intervals;
    const step = prior && prior.linkedId === linkedId ? Math.min(prior.step + 1, intervals.length - 1) : 0;
    const delay = intervals[step];
    if (delay) this.#current.set(id, { linkedId, step, until: this.#now() + delay });
  }
}
