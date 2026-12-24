import type { Gap, RecentRange } from '../ports/history.ts';

// Only inspected pages can close an interval. On saturation keep the last durable top:
// the next poll replays the newest page until there is room to track its gap.
export class RecentRanges {
  readonly #pending: Gap[];
  #top: number;

  constructor(cursor: number, saved: RecentRange | undefined, observed: number) {
    this.#top = Math.max(cursor, saved?.top ?? observed);
    this.#pending = [];
    if (!saved) return;
    for (const gap of [saved, ...(saved.gaps ?? [])]) {
      if (gap.before > cursor + 1) {
        this.#pending.push({ floor: Math.max(cursor,gap.floor), before: gap.before });
      }
    }
  }

  get top() { return this.#top; }
  get first() { return this.#pending[0]; }

  newest(head: number, before: number) {
    if (before) {
      if (this.#pending.length >= 33) return;
      this.#pending.push({ floor: this.#top, before });
    }
    this.#top = Math.max(head, this.#top);
  }

  consume(before: number) {
    const gap = this.first;
    if (!gap || (before && (before <= gap.floor || before >= gap.before))) throw Error('Invalid recovery range');
    if (before) gap.before = before;
    else this.#pending.shift();
  }

  snapshot(): RecentRange {
    const [first,...gaps] = this.#pending;
    return { floor: first?.floor ?? this.#top, before: first?.before ?? 0, top: this.#top,
      ...(gaps.length && { gaps }) };
  }
}
