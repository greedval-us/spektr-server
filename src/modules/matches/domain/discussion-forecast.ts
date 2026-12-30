import type { DiscussionCheck, DiscussionHint, DiscussionStore } from '../ports/history.ts';
import { CommentWindow } from './comment-window.ts';

const minute = 60000;

// One instance per authenticated reader. Persisted observations can move a
// visit forward, but never suppress a read, restore permissions or set a cursor.
export class DiscussionForecast {
  #pending: DiscussionCheck[] = [];
  readonly #seen = new Map<string, DiscussionCheck>();
  #history = new Map<string, DiscussionHint>();
  #previous = new Map<string, string>();
  #reloadAt = 0;
  #restartUntil = 0;
  readonly #missed = new Map<string, number>();

  multiple(ids: Iterable<string>) {
    const result = new Set<string>();
    for (const id of ids) {
      const recent = this.#seen.get(id);
      const known = this.#history.get(id);
      const previous = known && (!recent || known.groupId === recent.groupId) ? known.roots : [];
      let first: number | undefined;
      for (const root of [...previous, ...(recent?.roots ?? [])]) {
        if (!CommentWindow.open(root.postDate)) continue;
        if (first !== undefined && root.postId !== first) {
          result.add(id);
          break;
        }
        first = root.postId;
      }
    }
    return result;
  }

  async load(store: DiscussionStore | undefined, userId: string) {
    const now = Date.now();
    if (!userId || !store?.loadHints || now < this.#reloadAt) return;
    this.#history = await store.loadHints(userId);
    if (!this.#reloadAt && !this.#history.size && store.previousGroups) {
      this.#previous = await store.previousGroups(userId);
    }
    if (!this.#reloadAt && (this.#history.size || this.#previous.size) &&
        [...this.#history.values()].every(row => row.checkedAt <= now - 5 * minute)) {
      this.#restartUntil = now + 15 * minute;
    }
    this.#reloadAt = now + 60 * minute;
  }

  get restarting() { return Date.now() < this.#restartUntil; }
  get restoring() { return this.#restartUntil > 0; }
  get discovery() { return !this.restoring; }

  mayLookup(id: string, postId?: number) {
    return !!postId && postId !== this.#missed.get(id);
  }

  route(id: string, postId?: number) {
    if (!postId || !this.mayLookup(id,postId)) return;
    // After startup only current local observations can renew the route.
    if (this.restoring && Date.now() >= this.#restartUntil + 15 * minute) {
      const current = this.#seen.get(id);
      if (!current || current.checkedAt <= Date.now() - 15 * minute) return;
      return { groupId: current.groupId, postId };
    }
    const groupId = this.#history.get(id)?.groupId ?? this.#previous.get(id) ?? this.#seen.get(id)?.groupId;
    if (!groupId || (this.#seen.has(id) && this.#seen.get(id)?.groupId !== groupId)) return;
    return { groupId, postId };
  }

  discard(id: string, postId?: number) {
    this.#history.delete(id);
    this.#previous.delete(id);
    this.#seen.delete(id);
    if (postId) this.#missed.set(id,postId);
    if (this.#missed.size > 1024) this.#missed.delete(this.#missed.keys().next().value!);
  }

  // Cost and recent activity break ties inside a minute. They cannot cause a
  // busy channel to take the turn of a channel in an older deadline bucket.
  order(ids: Iterable<string>, deadlines: readonly string[]) {
    const now = Date.now(), hour = new Date(now).getUTCHours();
    const due = new Set(deadlines);
    const ranked = [];
    const initial = [];
    for (const id of ids) {
      const row = this.#history.get(id);
      const recent = this.#seen.get(id);
      if (!row && !recent && this.restarting && this.#previous.has(id)) initial.push(id);
      if (!row || (recent && (!due.has(id) || recent.groupId !== row.groupId))) continue;
      const { day, week, hours } = row;
      const activity = day.checks ? day : week;
      const checks = Math.max(1,activity.checks);
      const cost = Math.max(1,activity.requests / checks);
      const volume = (activity.comments / checks + (hours[hour] ?? 0) / 7) / cost;
      const known = row.roots.some(root => CommentWindow.open(root.postDate));
      const observed = activity.timedChecks ? (activity.durationMs ?? 0) / activity.timedChecks : 0;
      const lead = Math.min(30000, Math.max(observed, cost * 1000) + 1000 * volume);
      const { checkedAt, nextAt } = recent ?? row;
      const deadline = Math.min(nextAt, checkedAt + 4 * minute) - lead;
      if (deadline > now && !due.has(id)) continue;
      const age = Math.min(4, Math.floor((now - checkedAt) / minute));
      const score = volume + Number(known) - activity.empty / checks;
      ranked.push({id,age,score,deadline});
    }
    ranked.sort((a,b) => b.age-a.age || Math.floor(a.deadline/minute)-Math.floor(b.deadline/minute) || b.score-a.score);
    return [...new Set([...ranked.map(row=>row.id), ...initial, ...due])];
  }

  target(id: string, group: string) {
    const row = this.#history.get(id);
    if (!row || row.groupId !== group || !row.week.checks) return;
    const rate = row.day.comments / Math.max(1,row.day.checks);
    const peak = (row.hours[new Date().getUTCHours()] ?? 0) / 7;
    if (rate >= 20 || peak >= 60) return 30000;
    if (rate >= 5 || peak >= 20) return minute;
    if (row.day.comments && row.day.empty < row.day.checks / 2) return 2 * minute;
  }

  record(row: DiscussionCheck) {
    // Two distinct recent publications are enough to avoid single-thread
    // sampling. An empty poll must not erase them before the next DB refresh.
    const old = this.#seen.get(row.channelId);
    const previous = old?.groupId === row.groupId ? old.roots : undefined;
    const byPost = new Map([...(previous ?? []), ...(row.roots ?? [])].map(root => [root.postId, root]));
    const roots = [...byPost.values()].sort((a,b) => b.postDate - a.postDate).slice(0,2);
    this.#seen.delete(row.channelId);
    this.#seen.set(row.channelId, { ...row, roots });
    if (this.#seen.size > 1024) this.#seen.delete(this.#seen.keys().next().value!);
    this.#pending.push(row);
  }

  async flush(store: DiscussionStore | undefined, userId: string) {
    if (!this.#pending.length) return;
    const batch = this.#pending;
    this.#pending = [];
    if (userId) await store?.saveHints?.(userId, batch);
  }
}
