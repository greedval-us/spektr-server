import { rotateChats } from './chat-rotation.ts';

export class DiscussionRotation {
  readonly selected: readonly string[];
  readonly total: number;
  #remaining: number;
  #deferred = 0;

  constructor(ids: Iterable<string>, after: string | null, limit: number, priority = new Set<string>(),
    changed = new Set<string>()) {
    const channels = rotateChats(ids, after, id => id);
    this.total = channels.length;
    // A burst of edits must leave room for the regular cursor, including channels without push updates.
    const manual = channels.filter(id => priority.has(id));
    const ordinary = channels.filter(id => !priority.has(id));
    const slots = Math.max(0, Math.floor(limit / 2) - manual.length);
    const live = new Set(ordinary.filter(id => changed.has(id)).slice(0, slots));
    this.selected = [...manual, ...live, ...ordinary.filter(id => !live.has(id))].slice(0, limit);
    this.#remaining = limit;
    this.#deferred = this.total - this.selected.length;
  }

  postpone() { this.#deferred++; }

  takePage() {
    if (!this.#remaining) {
      this.#deferred++;
      return false;
    }
    this.#remaining--;
    return true;
  }

  get deferred() { return this.#deferred; }
}
