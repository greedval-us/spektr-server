// Telegram reorders dialogs by activity. A stable ID order also survives removal of the last channel.
export class DiscussionRotation {
  readonly selected: readonly string[];
  readonly total: number;
  #remaining: number;
  #deferred = 0;

  constructor(ids: Iterable<string>, after: string | null, limit: number, priority = new Set<string>()) {
    const ordered = Array.from(ids, id => BigInt(id)).sort((a, b) => a > b ? -1 : a < b ? 1 : 0);
    const cursor = BigInt(after ?? 0);
    const start = ordered.findIndex(id => id < cursor);
    const queue = start > 0 ? ordered.slice(start).concat(ordered.slice(0, start)) : ordered;
    this.total = queue.length;
    const channels = queue.map(String);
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
