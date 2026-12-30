import { discussionSchedule } from '../../../config/telegram.js';

type Plan = { checked: number; deadline: number; empty: number; version?: string | undefined };

// A channel without notifications still has a deadline. No ownership of cursors or I/O.
export class DiscussionCadence {
  readonly #plans = new Map<string, Plan>();
  readonly #now: () => number;
  constructor(now = Date.now) { this.#now = now; }

  deadline(id: string, interval?: number) {
    const row = this.#plans.get(id);
    if (row && interval) row.deadline = Math.min(row.deadline, row.checked + interval);
    return row?.deadline;
  }

  shortenQuietWaits(exclude?: ReadonlyMap<string, unknown>) {
    for (const [id, row] of this.#plans) {
      if (row.empty && !exclude?.has(id)) row.deadline = Math.min(row.deadline, row.checked + discussionSchedule.quietProbeMs);
    }
  }

  complete(id: string, count: number, version?: string, spare = false) {
    const old = this.#plans.get(id);
    const empty = count ? 0 : (old?.version === version ? old?.empty ?? 0 : 0) + 1;
    const checked = this.#now();
    const quiet = discussionSchedule.quietIntervalsMs;
    // Repeated short pages can represent a busy channel if the polls are close.
    const perMinute = count * 60_000 / Math.max(15_000, checked - (old?.checked ?? checked - 60_000));
    const interval = !count ? quiet[Math.min(empty, quiet.length) - 1]! :
      count >= 80 ? 15_000 : perMinute >= 20 ? 30_000 : perMinute >= 5 || count >= 20 ? 60_000 : 120_000;
    this.#plans.set(id, { version, empty, checked,
      deadline: checked + (spare ? Math.min(interval, discussionSchedule.quietProbeMs) : interval) });
  }

  skip(id: string, version?: string) {
    const row = this.#plans.get(id);
    return !!row && version !== undefined && row.version === version && row.deadline > this.#now();
  }

  #next() {
    let next = Infinity;
    for (const row of this.#plans.values()) next = Math.min(next,row.deadline);
    return next - this.#now();
  }

  delay() {
    const next = this.#next();
    return next === Infinity ? undefined : Math.max(0, next);
  }

  overdueSeconds() {
    return Math.max(0, -this.#next() / 1000);
  }

  due() {
    const now = this.#now();
    return [...this.#plans].filter(([,v]) => v.deadline <= now)
      .sort((a,b) => a[1].deadline-b[1].deadline).map(([id]) => id);
  }

  invalidate(id: string) { this.#plans.delete(id); }
  retain(ids: ReadonlyMap<string, unknown>) {
    for (const id of this.#plans.keys()) if (!ids.has(id)) this.invalidate(id);
  }
}
