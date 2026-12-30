import type { DiscussionCadence } from './discussion-cadence.ts';

// Timed checks stay independent of the ordinary pagination cursor.
export class FreshCommentPlanner {
  readonly #cadence: DiscussionCadence;
  constructor(cadence: DiscussionCadence) { this.#cadence = cadence; }

  // Alternate hints, deadlines and lagging heads. A continuous stream in one
  // lane cannot monopolise the checks between chronological pages.
  queue(eligible: ReadonlySet<string>, signals: ReadonlySet<string>,
    recovering: () => readonly string[] = () => [], now = Date.now,
    allowPoll: (id: string) => boolean = () => true) {
    const retryAt = new Map<string, number>();
    let turn = 0;
    const accept = (id: string) => eligible.has(id) && (retryAt.get(id) ?? 0) <= now();
    const lanes = [
      () => [...signals].find(accept),
      () => this.#cadence.delay() === 0 ? this.#cadence.due().find(id => accept(id) && allowPoll(id)) : undefined,
      () => recovering().find(id => accept(id) && allowPoll(id)),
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
