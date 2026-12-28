import { rotateChats } from './chat-rotation.ts';
import { discussionSchedule } from '../../../config/telegram.js';
import type { DiscussionProgress } from './discussion-progress.ts';

export class DiscussionRotation {
  readonly selected: readonly string[];
  readonly total: number;
  #remaining: number;
  #extra: number = discussionSchedule.recoveryPages;
  readonly #used = new Map<string, number>();
  readonly #progress: DiscussionProgress | undefined;
  readonly recent: readonly string[];
  readonly urgent: ReadonlySet<string>;
  readonly rotating: ReadonlySet<string>;
  readonly head: string | undefined;
  #deferred = 0;

  constructor(ids: Iterable<string>, after: string | null, limit: number, priority = new Set<string>(),
    changed = new Set<string>(), progress?: DiscussionProgress, recoveryLimit?: number, due: readonly string[] = []) {
    if (recoveryLimit !== undefined) this.#extra = recoveryLimit;
    this.#progress = progress;
    const channels = rotateChats(ids, after, id => id);
    this.total = channels.length;
    this.head = channels[0];
    // A burst of edits must leave room for the regular cursor, including channels without push updates.
    const manual = channels.filter(id => priority.has(id));
    const ordinary = channels.filter(id => !priority.has(id));
    const slots = Math.max(0, Math.floor(limit / 2) - manual.length);
    const eligible = new Set(ordinary);
    const recovering = (progress?.waiting() ?? []).filter(id => eligible.has(id))
      .slice(0, Math.min(slots, discussionSchedule.recentChannels));
    const arrivals = ordinary.filter(id => changed.has(id));
    const timed = due.filter(id => eligible.has(id));
    // A stream of push updates and busy recoveries must leave a slot for
    // the oldest overdue channel without notifications.
    const silent = timed.find(id => !changed.has(id) && !recovering.includes(id));
    const reserved = silent && slots >= 2 ? [silent] : [];
    const pushSlots = Math.ceil((slots - reserved.length) / 2);
    // Under pressure, most deadlines can be served between pages. Spending
    // every priority slot on repeat polls delays the first visit to new peers.
    const repeats = this.#extra < discussionSchedule.recoveryPages ? timed.slice(0, 2) : timed;
    const candidates = [...arrivals.slice(0, pushSlots), ...reserved, ...recovering, ...repeats, ...arrivals];
    const live = new Set([...new Set(candidates)].slice(0, slots));
    this.recent = recovering.filter(id => live.has(id));
    this.urgent = new Set([...live].filter(id => changed.has(id) || timed.includes(id)));
    const first = [...manual, ...this.urgent, ...[...live].filter(id => !this.urgent.has(id))];
    // Saving a priority jump as the rotation position would skip quiet peers
    // if a wait or budget exhaustion interrupts the first round.
    this.rotating = new Set(ordinary.filter(id => !live.has(id)).slice(0, Math.max(0, limit - first.length)));
    this.selected = [...first.slice(0, limit), ...this.rotating];
    this.#remaining = limit;
    this.#deferred = this.total - this.selected.length;
  }

  postpone() { this.#deferred++; }

  takePage(id?: string) {
    if (!this.#remaining) {
      // Continuations are admitted only after every selected channel got a turn.
      // The independent RPC budget still bounds the cost of the entire sweep.
      const used = id ? this.#used.get(id) ?? 0 : 0;
      if (id && this.#extra && used < (this.#progress?.allowance(id) ?? 0)) {
        this.#used.set(id, used + 1);
        this.#extra--;
        return true;
      }
      this.#deferred++;
      return false;
    }
    this.#remaining--;
    return true;
  }

  get deferred() { return this.#deferred; }
}
