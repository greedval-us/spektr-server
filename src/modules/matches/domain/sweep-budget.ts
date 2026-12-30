import { discussionSchedule, unreadSchedule } from '../../../config/telegram.js';

const maxThreads = 32;
const maxDiscussionRequests = 96;
const maxHistoryRequests = 240;

// A fresh reply changes the high-water mark and makes the thread eligible immediately.
export class ThreadCooldown {
  #until = new Map<string, number>();

  postpone(key: string) {
    this.#until.delete(key);
    this.#until.set(key, Date.now() + 30 * 60_000);
    if (this.#until.size > 1024) {
      const oldest = this.#until.keys().next();
      if (!oldest.done) this.#until.delete(oldest.value);
    }
  }

  ready(key: string) { return (this.#until.get(key) ?? 0) <= Date.now(); }
}

// Admit whole pages so exhaustion never interrupts a write or advances an unfinished cursor.
export class SweepBudget {
  readonly unavailable = new Set<string>();
  readonly cooldown: ThreadCooldown;
  constructor(cooldown = new ThreadCooldown()) { this.cooldown = cooldown; }

  #history = 0;
  #busy = false;
  #firstPass = false;
  prioritizeFirstPass() { this.#firstPass = true; }
  #refreshLimit = maxDiscussionRequests / 4;
  limitRecovery() {
    this.#busy = true;
    this.#refreshLimit = 8;
  }

  // Borrow only from this sweep's discussion quota. A busy reader still
  // reserves at least three quarters for ordinary visits and gap recovery.
  prioritizeFresh(lagSeconds: number) {
    if (!this.#busy) return;
    const limit = lagSeconds >= 180 ? maxDiscussionRequests / 4 : lagSeconds >= 60 ? 16 : 8;
    this.#refreshLimit = Math.max(this.#refreshLimit, limit);
  }
  recentLimit(refresh = false) {
    // A sampled head saves its remaining ranges for the next recovery round.
    if (this.#firstPass) return 1;
    // A loaded reader leaves reverse pagination to scheduled recovery.
    if (this.#busy) return refresh ? 1 : 2;
    return discussionSchedule.recentPages;
  }
  #discussion = 0;
  #refresh = 0;
  #threads = 0;
  #paused = new Set<string>();
  postpone(channel: string) { this.#paused.add(channel); }
  postponed(channel: string) { return this.#paused.has(channel); }

  available(discussion: boolean) {
    return discussion ? this.#threads < maxThreads && this.#discussion < maxDiscussionRequests : this.#history < maxHistoryRequests;
  }

  request(discussion: boolean, refresh = false) {
    if (refresh) this.#refresh++;
    if (discussion) this.#discussion++;
    else this.#history++;
  }

  thread() { return this.#threads++ < maxThreads; }

  // A checkpoint can finish its page, but cannot keep consuming ordinary turns.
  get canRefresh() {
    return this.available(true) && this.#refresh < this.#refreshLimit;
  }

  get canPoll() {
    return !this.#busy || this.#refresh < 8;
  }

  nextLimit(selected: number, elapsedMs: number, overdue: boolean) {
    const base = discussionSchedule.pagesPerSweep;
    if (!selected || this.unavailable.size || this.#history >= maxHistoryRequests / 2) return base;
    // Keep one base round of requests in reserve for additional lookups.
    // Older work can use the full sweep interval, even when RPC waits dominate.
    const windowMs = unreadSchedule.sweepMs * (overdue ? 1 : 0.6);
    const capacity = Math.min(
      windowMs / Math.max(1, elapsedMs),
      (maxDiscussionRequests - base) / Math.max(1, this.#discussion),
      0.75 * maxThreads / Math.max(1, this.#threads),
    );
    return Math.max(base, Math.min(discussionSchedule.catchUpPages, Math.floor(selected * capacity)));
  }

  get requests() { return this.#history + this.#discussion; }
}
