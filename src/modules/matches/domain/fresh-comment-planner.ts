import type { DiscussionCadence } from './discussion-cadence.ts';

// Timed checks stay independent of the ordinary pagination cursor.
export class FreshCommentPlanner {
  readonly #cadence: DiscussionCadence;
  constructor(cadence: DiscussionCadence) { this.#cadence = cadence; }

  // Recheck arrivals between pages. A task can preempt only once per sweep.
  queue(eligible: ReadonlySet<string>, signals: ReadonlySet<string>) {
    const served = new Set<string>();
    return () => {
      const accept = (id: string) => eligible.has(id) && !served.has(id);
      const id = [...signals].find(accept) ?? (this.#cadence.delay() === 0 ? this.#cadence.due().find(accept) : undefined);
      if (id) served.add(id);
      return id;
    };
  }
}
