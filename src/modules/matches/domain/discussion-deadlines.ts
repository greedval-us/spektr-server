// A thread sample only covers the selected post. Keep the last full visit
// separate, so a quiet top post cannot retire work on older threads.
type Visit = { checked: number; full: number; group: string; postId: number; topId: number };
const minute = 60000;
// The early queue is bounded independently of the per-sweep RPC budget.
const maxBatch = 30;
const target = 3 * minute;
const dispatchReserve = 5000;

export class DiscussionDeadlines {
  readonly #visits = new Map<string, Visit>();
  readonly #now: () => number;
  readonly #started: number;
  constructor(now = Date.now) {
    this.#now = now;
    this.#started = now();
  }

  get drain() { return this.#now() - this.#started > 10 * minute; }

  retain(ids: ReadonlyMap<string, unknown>) {
    for (const id of this.#visits.keys()) if (!ids.has(id)) this.#visits.delete(id);
  }

  observe(id: string, checked: number, group: string, postId: number, topId: number, full: boolean) {
    const old = this.#visits.get(id);
    this.#visits.set(id, { checked, group, postId, topId: Math.max(topId, this.after(id,group,postId)),
      full: full ? checked : old?.group === group ? old.full : 0 });
  }

  after(id: string, group: string, postId: number) {
    const row = this.#visits.get(id);
    return row?.group === group && row.postId === postId ? row.topId : 0;
  }

  plan(ids: readonly string[], probes: ReadonlyMap<string, unknown>, signals: ReadonlySet<string>, discovery = false) {
    const now = this.#now();
    const rows = ids.map(id => {
      const row = this.#visits.get(id);
      const age = row ? now - row.checked : Infinity;
      const rank = age >= 4*minute ? 5 : age >= 210000 ? 4 : age >= 3*minute ? 3 :
        age >= 2*minute ? 2 : age >= minute ? 1 : 0;
      return { id, age, rank, full: row?.full ?? 0, signal: signals.has(id) };
    });
    rows.sort((a,b) => b.rank - a.rank || Number(b.signal)-Number(a.signal) || b.age - a.age);
    const candidates = rows.filter(row => !probes.has(row.id));
    // Reserve full group reads every round, oldest history first.
    const quota = Math.ceil(ids.length / (now - this.#started > 15*minute ? 4 : 10));
    const full = new Set(candidates.sort((a,b) => a.full-b.full).slice(0, quota).map(r => r.id));
    const due = rows.filter(row => row.signal || row.age >= target - dispatchReserve);
    // On an initial index at most 40 two-request visits leave room for
    // 16 extra lookups. A resumed reader must also share turns with gaps.
    const selected = due.slice(0, discovery ? 40 : maxBatch).map(row => ({
      id: row.id, thread: !row.signal && !probes.has(row.id) && !full.has(row.id),
    }));
    return { selected, deferred: due.length-selected.length, wake: Math.max(0,target-(rows[0]?.age ?? 0)) };
  }
}
