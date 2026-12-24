export type Latency = {
  count: number; p50Ms: number; p90Ms: number; p95Ms: number; maximumMs: number; sampledAt: string;
};

// Bounded even for a continuously connected busy account. No message or peer data.
export class LatencyWindow {
  readonly #values: { at: number; ms: number }[] = [];
  readonly #limit: number;
  readonly #now: () => number;
  #index = 0;

  constructor(limit = 1024, now = Date.now) { this.#limit = limit; this.#now = now; }

  add(ms: number, at = this.#now()) {
    if (!Number.isFinite(ms) || ms < 0 || !Number.isFinite(at)) return;
    this.#values[this.#index] = { at, ms: Math.round(ms) };
    this.#index = (this.#index + 1) % this.#limit;
  }

  snapshot(): Latency | undefined {
    const since = this.#now() - 3600000;
    const values = this.#values.filter(v => v.at >= since);
    const count = values.length;
    if (!count) return;
    const latest = values.reduce((max, x) => Math.max(max, x.at), 0);
    values.sort((a,b) => a.ms - b.ms);
    const rank = (p: number) => values[Math.ceil(count * p) - 1]!.ms;
    return { count, p50Ms: rank(.5), p90Ms: rank(.9), p95Ms: rank(.95), maximumMs: rank(1),
      sampledAt: new Date(latest).toISOString() };
  }
}
