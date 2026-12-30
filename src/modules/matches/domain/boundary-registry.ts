export type BoundaryReason = 'empty' | 'wrong_peer' | 'invalid' | 'not_before' | 'no_progress' | 'empty_page' | 'stale_page';
export type Boundary = {
  revision?: string; source: string; start: number; cursor: number; upper: number; reason: BoundaryReason; attempt: number; retryAt: number;
};
export interface BoundaryStore {
  put(row: Boundary, revision?: string): Promise<string | void | null>;
  clear(source: string, revision?: string): Promise<void>;
}
export type BoundaryScope = ReturnType<BoundaryRegistry['scope']>;

// Loaded once per identity and sweep. Neither a changed owner nor a new window inherits a hold.
export class BoundaryRegistry {
  readonly #rows: Map<string, Boundary>;
  readonly #store: BoundaryStore | undefined;
  readonly #now: () => number;
  readonly #report: ((account: string, row: Boundary) => void) | undefined;
  readonly #account: string;

  constructor(account: string, rows: Boundary[] = [], store?: BoundaryStore, now = Date.now,
    report?: (account: string, row: Boundary) => void) {
    this.#rows = new Map(rows.map(r => [r.source, r]));
    this.#store = store;
    this.#account = account;
    this.#now = now;
    this.#report = report;
  }

  due() {
    const now = this.#now();
    return [...this.#rows.values()].filter(row => row.retryAt <= now).sort((a,b) => a.retryAt - b.retryAt);
  }

  has(source: string) { return this.#rows.has(source); }

  nextDelay() {
    let next = Infinity;
    const now = this.#now();
    for (const row of this.#rows.values()) next = Math.min(next, row.retryAt);
    return next === Infinity ? undefined : Math.max(0, next - now);
  }

  async #save(next: Boundary, row?: Boundary) {
    if (this.#rows.get(next.source) !== row) return false;
    const revision = await this.#store?.put(next, row?.revision);
    if (revision === null) return false;
    if (typeof revision === 'string') next.revision = revision;
    this.#rows.set(next.source, next);
    return true;
  }

  scope(source: string, start: number, cursor: number) {
    const row = this.#rows.get(source);
    const previous = row?.start === start && row.cursor === cursor ? row : undefined;
    const now = this.#now();
    const paused = previous && previous.retryAt > now ? previous : undefined;
    // Only an empty history page uses the upper bound as a sampled head.
    // It is never a verified bound for a subsequent binary seek.
    const sampled = previous?.reason === 'empty_page' && source.startsWith('history:');
    return {
      retry: !!previous && previous.retryAt <= now,
      upper: sampled ? 0 : previous?.upper ?? 0,
      paused,
      // Recheck even an unchanged head on the second and subsequent
      // deadlines: a previously empty sample may have been transient.
      sampledTop: sampled && (paused || previous.attempt === 1) ? previous.upper : undefined,
      rememberSample: async (upper: number) => {
        if (sampled && paused && upper !== paused.upper) await this.#save({ ...paused, upper }, paused);
      },
      defer: async (reason: BoundaryReason, upper = 0) => {
        const attempt = Math.min(3, (previous?.attempt ?? 0) + 1);
        const minutes = attempt === 1 ? 5 : attempt === 2 ? 15 : 60;
        const next: Boundary = { source, start, cursor, upper, reason, attempt, retryAt: this.#now() + minutes * 60000 };
        if (await this.#save(next, row)) this.#report?.(this.#account, next);
        return next;
      },
      resolve: async () => {
        if (!row || this.#rows.get(source) !== row) return;
        await this.#store?.clear(source, row.revision);
        this.#rows.delete(source);
      },
    };
  }
}
