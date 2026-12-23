import { discussionSchedule } from '../../../config/telegram.js';

// Per connection. Times from Telegram are seconds, observation times are local milliseconds.
type Sample = {
  group: string; cursor: number; date: number; head: number; headDate: number;
  checked: number; recent: number; attempted: number; full: number; pages: number;
};

export class DiscussionProgress {
  readonly #samples = new Map<string, Sample>();

  retain(ids: ReadonlyMap<string, unknown>) {
    for (const id of this.#samples.keys()) if (!ids.has(id)) this.#samples.delete(id);
  }

  forget(id: string) { this.#samples.delete(id); }

  #get(id: string, group: string) {
    const previous = this.#samples.get(id);
    if (previous?.group === group) return previous;
    const sample = { group, cursor: 0, date: 0, head: 0, headDate: 0, checked: 0, recent: 0, attempted: 0, full: 0, pages: 0 };
    this.#samples.set(id, sample);
    return sample;
  }

  history(id: string, group: string, cursor: number, date: number, full: boolean) {
    const row = this.#get(id, group);
    if (cursor !== row.cursor || date) row.date = date;
    row.cursor = cursor;
    row.pages++;
    row.checked = Date.now();
    row.full = full ? row.full + 1 : 0;
    if (!full || cursor >= row.head) {
      row.head = cursor;
      row.headDate = row.date;
    }
  }

  recent(id: string, group: string, head: number, date: number) {
    const row = this.#get(id, group);
    row.recent = Date.now();
    if (head > row.head) {
      row.head = head;
      row.headDate = date;
    }
  }

  beginRecent(id: string, group: string, cursor: number) {
    const row = this.#samples.get(id);
    if (row?.group !== group) return cursor;
    row.attempted = Date.now();
    return Math.max(cursor, row.head);
  }

  // Least recently sampled first. A noisy feed cannot own the fast path forever.
  waiting() {
    return [...this.#samples].filter(([, row]) => row.full)
      .sort(([, a], [, b]) => a.attempted - b.attempted || a.checked - b.checked)
      .map(([id]) => id);
  }

  due(id: string) {
    const row = this.#samples.get(id);
    return !!row?.full && Date.now() - row.recent >= discussionSchedule.recentIntervalMs;
  }

  behind(id: string) { return Boolean(this.#samples.get(id)?.full); }

  allowance(id: string) {
    const row = this.#samples.get(id);
    if (!row?.full) return 0;
    const lag = row.date ? row.headDate - row.date : 0;
    if (lag >= 3600) return 16;
    if (lag >= 300 || row.full >= 4) return 8;
    return row.full >= 2 ? 4 : 2;
  }

  report(id: string) {
    const row = this.#samples.get(id);
    if (!row?.checked) return;
    const lag = !row.full ? 0 : row.head > row.cursor && row.date && row.headDate
      ? Math.max(0, row.headDate - row.date) : undefined;
    return {
      ...(lag !== undefined && { lagSeconds: lag }),
      checkedAt: new Date(row.checked).toISOString(),
      ...(row.date && { cursorAt: new Date(row.date * 1000).toISOString() }),
      ...(row.headDate && { latestAt: new Date(row.headDate * 1000).toISOString() }),
      ...(row.recent && { recentCheckedAt: new Date(row.recent).toISOString() }),
      pages: row.pages, behind: !!row.full,
    };
  }
}
