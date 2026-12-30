import { discussionSchedule } from '../../../../config/telegram.js';
import { remember } from './discussion-cache.ts';
import type { DiscussionHead } from './discussion-post.ts';

type Dialogs = {
  discussions: ReadonlyMap<string, unknown>;
  discussionHeads: ReadonlyMap<string, DiscussionHead>;
  stalled: boolean;
};

// Signals affect scheduling only. Neither reply counters nor live message IDs
// prove that the messages between two observations have been collected.
export class DiscussionSignals {
  readonly changed = new Set<string>();
  #heads = new Map<string, DiscussionHead>();
  readonly #live = new Map<string, { maxId: number; count: number }>();

  reset() {
    this.#heads.clear();
    this.#live.clear();
  }

  mark(id: string) {
    this.changed.add(id);
    if (this.changed.size > discussionSchedule.maxPendingPostUpdates) {
      const oldest = this.changed.values().next();
      if (!oldest.done) this.changed.delete(oldest.value);
    }
  }

  live(channel: string, group: string, post: number, maxId: number, count = 0) {
    const key = [channel, group, post].join(':');
    const head = this.#heads.get(channel);
    const known = head?.id === post && head.groupId === group ? head : undefined;
    const previous = this.#live.get(key);
    const last = Math.max(known?.maxId ?? 0, previous?.maxId ?? 0);
    const total = Math.max(known?.count ?? 0, previous?.count ?? 0);
    if (maxId <= last && count <= total) return false;
    remember(this.#live, key, { maxId: Math.max(last, maxId), count: Math.max(total, count) },
      discussionSchedule.maxPendingPostUpdates);
    return maxId ? maxId > last : count > total;
  }

  observeDialogs = ({ discussions, discussionHeads, stalled }: Dialogs) => {
    const next = stalled ? new Map(this.#heads) : new Map<string, DiscussionHead>();
    for (const [id, head] of discussionHeads) {
      if (!discussions.has(id)) continue;
      next.set(id, head);
      const previous = this.#heads.get(id);
      if (!previous || !head.count || head.id < previous.id) continue;
      const same = previous.id === head.id && previous.groupId === head.groupId;
      if (same && head.count <= previous.count && (head.maxId ?? 0) <= (previous.maxId ?? 0)) continue;
      const live = this.#live.get([id, head.groupId, head.id].join(':'));
      if (live && (head.maxId ? head.maxId <= live.maxId : head.count <= live.count)) continue;
      this.mark(id);
    }
    this.#heads = next;
  };
}
