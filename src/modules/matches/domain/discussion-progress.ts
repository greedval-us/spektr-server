import { DiscussionTrend } from './discussion-trend.ts';
import { discussionSchedule } from '../../../config/telegram.js';

// Per connection. Times from Telegram are seconds, observation times are local milliseconds.
type Sample = {
  boundary?: { boundaryReason: string; retryAt: number }; advanced: number; trend: DiscussionTrend; freshLag?: number; sampledAt?: number;
  group: string; cursor: number; date: number; head: number; headDate: number;
  checked: number; recent: number; attempted: number; full: number; pages: number;
};

export class DiscussionProgress {
  readonly #samples = new Map<string, Sample>();

  readonly #now: () => number;
  constructor(now = Date.now) { this.#now = now; }

  retain(ids: ReadonlyMap<string, unknown>) {
    for (const id of this.#samples.keys()) if (!ids.has(id)) this.#samples.delete(id);
  }

  forget(id: string) { this.#samples.delete(id); }

  #get(id: string, group: string) {
    const previous = this.#samples.get(id);
    if (previous?.group === group) return previous;
    const sample: Sample = { group, advanced: this.#now(), trend: new DiscussionTrend(), cursor: 0, date: 0, head: 0, headDate: 0, checked: 0, recent: 0, attempted: 0, full: 0, pages: 0 };
    this.#samples.set(id, sample);
    return sample;
  }

  blocked(id: string, group: string, cursor: number, boundaryReason: string, retryAt: number) {
    const row = this.#get(id, group);
    row.boundary = { boundaryReason, retryAt };
    row.cursor = cursor;
    row.date = 0;
    row.checked = this.#now();
    row.full ||= 1;
    row.trend = new DiscussionTrend();
  }

  history(id: string, group: string, cursor: number, date: number, full: boolean, latestCommentDate?: number) {
    const row = this.#get(id, group);
    delete row.boundary;
    if (cursor > row.cursor) row.advanced = this.#now();
    if (cursor !== row.cursor || date) row.date = date;
    row.cursor = cursor;
    row.pages++;
    row.checked = this.#now();
    if (!full && !latestCommentDate) delete row.freshLag;
    if (!full && latestCommentDate && cursor >= row.head) {
      row.sampledAt = row.checked;
      row.freshLag = Math.max(0, Math.floor(row.checked / 1000) - latestCommentDate);
    }
    row.full = full ? row.full + 1 : 0;
    if (!full || cursor >= row.head) {
      row.head = cursor;
      row.headDate = row.date;
      row.trend.observe(row.checked, 0);
    }
  }

  recent(id: string, group: string, head: number, date: number, freshLag?: number) {
    const row = this.#get(id, group);
    row.recent = this.#now();
    if (freshLag === undefined) delete row.freshLag;
    if (head > row.head) {
      row.sampledAt = row.recent;
      row.head = head;
      row.headDate = date;
      if (freshLag !== undefined) row.freshLag = freshLag;
    }
    if (row.date && row.headDate) row.trend.observe(row.recent, row.headDate - row.date);
  }

  beginRecent(id: string, group: string, cursor: number) {
    const row = this.#samples.get(id);
    if (row?.group !== group) return cursor;
    row.attempted = this.#now();
    return Math.max(cursor, row.head);
  }

  // Least recently sampled first. A noisy feed cannot own the fast path forever.
  waiting() {
    return [...this.#samples].filter(([, row]) => row.full)
      .sort(([, a], [, b]) => a.attempted - b.attempted || a.checked - b.checked)
      .map(([id]) => id);
  }

  nextCheckMs() {
    let interval: number | undefined;
    for (const row of this.#samples.values()) {
      if (!row.full) continue;
      const left = row.recent + this.#interval(row) - this.#now();
      interval = Math.min(interval ?? Infinity, Math.max(0, left));
    }
    return interval;
  }

  #interval(row: Sample) {
    return row.head - row.cursor >= discussionSchedule.commentsPerPage ? 15_000 : discussionSchedule.recentIntervalMs;
  }

  due(id: string) {
    const row = this.#samples.get(id);
    return !!row?.full && this.#now() - row.recent >= this.#interval(row);
  }

  behind(id: string) { return Boolean(this.#samples.get(id)?.full); }

  allowance(id: string) {
    const row = this.#samples.get(id);
    if (!row?.full || row.boundary) return 0;
    const lag = row.date ? row.headDate - row.date : 0;
    if (lag >= 3600) return 16;
    if (lag >= 300 || row.full >= 4) return 8;
    return row.full >= 2 ? 4 : 2;
  }

  #validLag(row: Sample) {
    return row.sampledAt !== undefined && this.#now() - row.sampledAt < 300000 && row.freshLag !== undefined;
  }

  summary() {
    let commentLagSeconds: number | undefined;
    let freshCommentSeconds: number | undefined;
    let projection: { etaSeconds?: number; recoveryRate?: number } = {};
    let recoveringDiscussions = 0, stalledDiscussions = 0;
    for (const row of this.#samples.values()) {
      if (this.#validLag(row)) freshCommentSeconds = Math.max(freshCommentSeconds ?? 0, row.freshLag!);
      if (!row.full) continue;
      recoveringDiscussions++;
      if (this.#now() - row.advanced > 900000) stalledDiscussions++;
      if (row.head > row.cursor && row.date && row.headDate) {
        const lag = Math.max(0, row.headDate - row.date);
        if (commentLagSeconds === undefined || lag > commentLagSeconds) {
          commentLagSeconds = lag;
          projection = row.trend.estimate(lag, this.#now() - row.advanced > 900000);
        }
      }
    }
    return {
      ...(projection.etaSeconds && { commentEtaSeconds: projection.etaSeconds, commentRecoveryRate: projection.recoveryRate }),
      ...(recoveringDiscussions && { recoveringDiscussions, stalledDiscussions }),
      ...(commentLagSeconds !== undefined && { commentLagSeconds }),
      ...(freshCommentSeconds !== undefined && { freshCommentSeconds }),
    };
  }

  report(id: string) {
    const row = this.#samples.get(id);
    if (!row?.checked) return;
    const lag = !row.full ? 0 : row.head > row.cursor && row.date && row.headDate
      ? Math.max(0, row.headDate - row.date) : undefined;
    const stalled = !!row.full && this.#now() - row.advanced > 900000;
    return {
      ...row.boundary, stalled, ...row.trend.estimate(lag, stalled),
      ...(this.#validLag(row) && { freshLagSeconds: row.freshLag }),
      ...(lag !== undefined && { lagSeconds: lag }),
      checkedAt: new Date(row.checked).toISOString(),
      ...(row.date && { cursorAt: new Date(row.date * 1000).toISOString() }),
      ...(row.headDate && { latestAt: new Date(row.headDate * 1000).toISOString() }),
      ...(row.recent && { recentCheckedAt: new Date(row.recent).toISOString() }),
      pages: row.pages, behind: !!row.full,
    };
  }
}
