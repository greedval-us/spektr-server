import type { DiscussionCadence } from './discussion-cadence.ts';

// Timed checks stay independent of the ordinary pagination cursor.
export class FreshCommentPlanner {
  readonly #cadence: DiscussionCadence;
  constructor(cadence: DiscussionCadence) { this.#cadence = cadence; }

  // Alternate hints, deadlines and lagging heads. A continuous stream in one
  // lane cannot monopolise the checks between chronological pages.
  queue(eligible: ReadonlySet<string>, signals: ReadonlySet<string>,
    recovering: () => readonly string[] = () => [], now = Date.now) {
    const retryAt = new Map<string, number>();
    let turn = 0;
    const accept = (id: string) => eligible.has(id) && (retryAt.get(id) ?? 0) <= now();
    const lanes = [
      () => [...signals].find(accept),
      () => this.#cadence.delay() === 0 ? this.#cadence.due().find(accept) : undefined,
      () => recovering().find(accept),
    ];
    return () => {
      for (let attempt = 0; attempt < lanes.length; attempt++) {
        const next = lanes[turn]!;
        turn = (turn + 1) % lanes.length;
        const id = next();
        if (id) {
          retryAt.set(id, now() + 15_000);
          return id;
        }
      }
    };
  }
}
