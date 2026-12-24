import { LatencyWindow } from '../../../shared/latency-window.ts';
import { RollingVolume } from './rolling-volume.ts';

type Counts = { method: string; requests: number; floodWaits: number };
export type RequestPriority = 'interactive' | 'messages' | 'maintenance' | 'live' | 'background' | 'recovery' | 'retry' | 'fresh' | 'join';

// Per connection. Keep only method names and counters, never RPC arguments or responses.
export class RpcActivity {
  pressure?: () => 'normal' | 'elevated' | 'high' | 'critical';
  pacing?: () => { accountGapMs: number; recovering: boolean };
  #now: () => number;
  readonly #volume = new RollingVolume();
  #methods = new Map<string, Counts>();
  readonly waitTimes = new LatencyWindow();
  #queued = 0;
  #dispatched = 0;
  #queueMs = 0;
  #usage = { fresh: 0, join: 0, probes: 0, interactive: 0, live: 0, messages: 0, maintenance: 0, recovery: 0, background: 0, retry: 0, sharedReads: 0 };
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
        const kind = method === 'updates.GetState' ? 'probes' : workload?.() ?? 'background';
        this.#usage[kind]++;
        this.waitTimes.add(started - queuedAt);
        this.#queueMs += Math.max(0, started - queuedAt);
        this.#dispatched++;
        this.#volume.add(started);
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

  summary() {
    return { queued: this.#queued, ...this.#volume.totals(this.#now()), ...this.pacing?.(),
      usage: { ...this.#usage, averageQueueMs: Math.round(this.#queueMs / Math.max(1, this.#dispatched)) },
      averageMs: Math.round(this.#elapsed / Math.max(1, this.#finished)), floodWaits: this.#waits,
      methods: Array.from(this.#methods.values(), counts => ({ ...counts })).sort((a, b) => b.requests - a.requests) };
  }
}
