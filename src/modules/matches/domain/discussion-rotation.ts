import { rotateChats } from './chat-rotation.ts';

export class DiscussionRotation {
  readonly selected: readonly string[];
  readonly total: number;
  #remaining: number;
  #deferred = 0;

  constructor(ids: Iterable<string>, after: string | null, limit: number, priority = new Set<string>()) {
    const channels = rotateChats(ids, after, id => id);
    this.total = channels.length;
    if (priority.size) channels.sort((a, b) => Number(priority.has(b)) - Number(priority.has(a)));
    this.selected = channels.slice(0, limit);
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
