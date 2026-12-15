type Counts = { method: string; requests: number; floodWaits: number };
export type RequestPriority = 'interactive' | 'live' | 'background' | 'retry';

// Per connection. Keep only method names and counters, never RPC arguments or responses.
export class RpcActivity {
  pacing?: () => { accountGapMs: number; recovering: boolean };
  #now: () => number;
  #minutes = new Map<number, number>();
  #methods = new Map<string, Counts>();
  #queued = 0;
  #dispatched = 0;
  #queueMs = 0;
  #usage = { probes: 0, interactive: 0, live: 0, background: 0, retry: 0, sharedReads: 0 };
  #finished = 0;
  #elapsed = 0;
  #waits = 0;

  constructor(now = Date.now) { this.#now = now; }

  sharedRead() { this.#usage.sharedReads++; }

  async track<T>(method: string, schedule: (dispatch: (signal: AbortSignal) => Promise<T>) => Promise<T>,
    send: (signal: AbortSignal) => Promise<T>, workload?: () => RequestPriority) {
    const queuedAt = this.#now();
    this.#queued++;
    let dispatched = false;
    try {
      return await schedule(async signal => {
        dispatched = true;
        this.#queued--;
        const started = this.#now();
        // A queued read may be promoted or lose subscribers before dispatch.
        this.#usage[method === 'updates.GetState' ? 'probes' : workload?.() ?? 'background']++;
        this.#queueMs += Math.max(0, started - queuedAt);
        this.#dispatched++;
        const minute = Math.floor(started / 60000);
        this.#minutes.set(minute, (this.#minutes.get(minute) ?? 0) + 1);
        if (this.#minutes.size > 1440) this.#expire(minute);
        const counts = this.#methods.get(method) ?? { method, requests: 0, floodWaits: 0 };
        counts.requests++;
        this.#methods.set(method, counts);
        try { return await send(signal); }
        finally {
          this.#elapsed += Math.max(0, this.#now() - started);
          this.#finished++;
        }
      });
    } finally {
      if (!dispatched) this.#queued--;
    }
  }

  flood(method: string) {
    const counts = this.#methods.get(method);
    if (counts) counts.floodWaits++;
    this.#waits++;
  }

  #expire(current: number) {
    for (const minute of this.#minutes.keys()) {
      if (minute <= current - 1440 || minute > current) this.#minutes.delete(minute);
    }
  }

  summary() {
    const current = Math.floor(this.#now() / 60000);
    this.#expire(current);
    let hour = 0, day = 0;
    for (const [minute, count] of this.#minutes) {
      if (minute > current - 60) hour += count;
      day += count;
    }
    return { queued: this.#queued, minute: this.#minutes.get(current) ?? 0, hour, day, ...this.pacing?.(),
      usage: { ...this.#usage, averageQueueMs: Math.round(this.#queueMs / Math.max(1, this.#dispatched)) },
      averageMs: Math.round(this.#elapsed / Math.max(1, this.#finished)), floodWaits: this.#waits,
      methods: Array.from(this.#methods.values(), counts => ({ ...counts })).sort((a, b) => b.requests - a.requests) };
  }
}
