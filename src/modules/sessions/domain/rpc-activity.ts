import { LatencyWindow } from '../../../shared/latency-window.ts';
import { RollingVolume } from './rolling-volume.ts';
import { hash } from 'node:crypto';

type Counts = { method: string; requests: number; floodWaits: number };
export type RequestPriority = 'interactive' | 'messages' | 'maintenance' | 'live' | 'background' | 'recovery' | 'retry' | 'fresh' | 'join';

const minuteMs = 60_000;
const minute = (at: number) => Math.floor(at / minuteMs);
const counters = () => ({ checks: 0, discussionRequests: 0, cacheHits: 0, requests: 0, queuedRequests: 0, queueMs: 0, busyMs: 0,
  responses: 0, responseMs: 0, intervals: 0, intervalMs: 0, longestMs: 0 });
const recentCounters = () => ({ requests5m: 0, checks5m: 0, discussionRequests5m: 0, freshChecks5m: 0, freshRequests5m: 0 });

// Per connection. Keep only method names and counters, never RPC arguments or responses.
export class RpcActivity {
  pressure?: () => 'normal' | 'elevated' | 'high' | 'critical';
  admission?: () => { localQueueP90Ms?: number; schedulerSparePercent: number; slowing: boolean;
    globalGapMs?: number; activeAccounts?: number };
  pacing?: () => { accountGapMs: number; recovering: boolean };
  #now: () => number;
  readonly #started: number;
  readonly #minutes = new Map<number, ReturnType<typeof counters>>();
  readonly #seconds = new Map<number, ReturnType<typeof recentCounters>>();
  #busySince = 0;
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
  readonly #pages = new Map<string, string>();
  readonly #reads = { pageReads: 0, emptyPages: 0, repeatedPages: 0, cacheHits: 0 };

  #bucket(at: number) {
    const id = minute(at);
    const previous = this.#minutes.get(id);
    if (previous) return previous;
    const bucket = counters();
    this.#minutes.set(id, bucket);
    // A long wait can backfill earlier minutes after an intervening cache hit.
    if (this.#minutes.size > 60) this.#minutes.delete(Math.min(...this.#minutes.keys()));
    return bucket;
  }

  cacheHit() {
    this.#reads.cacheHits++;
    this.#bucket(this.#now()).cacheHits++;
  }

  // Minute buckets can lose almost a fifth of a short window at rollover.
  // Keep five minutes of counts at second precision, independent of event volume.
  #second(now: number) {
    const id = Math.floor(now / 1000);
    const previous = this.#seconds.get(id);
    if (previous) return previous;
    const bucket = recentCounters();
    this.#seconds.set(id, bucket);
    if (this.#seconds.size > 300) this.#seconds.delete(this.#seconds.keys().next().value!);
    return bucket;
  }

  recent() {
    const now = Math.floor(this.#now() / 1000);
    const totals = recentCounters();
    for (const [id, bucket] of this.#seconds) {
      if (id <= now - 300 || id > now) {
        this.#seconds.delete(id);
        continue;
      }
      totals.requests5m += bucket.requests5m;
      totals.checks5m += bucket.checks5m;
      totals.discussionRequests5m += bucket.discussionRequests5m;
      totals.freshChecks5m += bucket.freshChecks5m;
      totals.freshRequests5m += bucket.freshRequests5m;
    }
    return totals;
  }

  discussionCheck(requests: number, fresh: boolean, intervalMs?: number) {
    const now = this.#now();
    const bucket = this.#bucket(now);
    bucket.checks++;
    bucket.discussionRequests += requests;
    if (intervalMs !== undefined && intervalMs >= 0) {
      bucket.intervals++;
      bucket.intervalMs += intervalMs;
      bucket.longestMs = Math.max(bucket.longestMs, intervalMs);
    }
    const recent = this.#second(now);
    recent.checks5m++;
    recent.discussionRequests5m += requests;
    if (fresh) {
      recent.freshChecks5m++;
      recent.freshRequests5m += requests;
    }
  }

  // Overlapping waits contribute only once to queue occupancy. Cancelled
  // requests occupied a slot too, but never count as dispatched requests.
  #leaveQueue(now: number) {
    if (--this.#queued) return;
    let start = Math.max(this.#busySince, (minute(now) - 59) * minuteMs);
    while (start < now) {
      const end = Math.min(now, (minute(start) + 1) * minuteMs);
      this.#bucket(start).busyMs += end - start;
      start = end;
    }
  }

  // Same 60 minute buckets as RollingVolume. Include waits still in progress
  // without closing them when a second operator refreshes the dashboard.
  hour() {
    const now = this.#now();
    const first = minute(now) - 59;
    const from = Math.max(first * minuteMs, this.#started);
    const totals = counters();
    for (const [id, bucket] of this.#minutes) {
      if (id < first || id > minute(now)) {
        this.#minutes.delete(id);
        continue;
      }
      totals.checks += bucket.checks;
      totals.discussionRequests += bucket.discussionRequests;
      totals.cacheHits += bucket.cacheHits;
      totals.requests += bucket.requests;
      totals.queuedRequests += bucket.queuedRequests;
      totals.queueMs += bucket.queueMs;
      totals.responses += bucket.responses;
      totals.responseMs += bucket.responseMs;
      totals.intervals += bucket.intervals;
      totals.intervalMs += bucket.intervalMs;
      totals.longestMs = Math.max(totals.longestMs, bucket.longestMs);
      totals.busyMs += bucket.busyMs;
    }
    if (this.#queued) totals.busyMs += Math.max(0, now - Math.max(from, this.#busySince));
    const windowMs = Math.max(0, now - from);
    return { ...totals, busyMs: Math.min(windowMs, totals.busyMs), windowMs,
      observedSeconds: Math.min(3600, Math.max(0, Math.floor((now - this.#started) / 1000))) };
  }

  // Diagnostics only. Neither the request (which can include an access hash) nor
  // message content survives the call. Never skip processing based on a fingerprint.
  pageRead(key: string, rows: readonly { id: number; editDate?: number | undefined }[]) {
    this.#reads.pageReads++;
    const request = hash('sha256',key);
    const previous = this.#pages.get(request);
    this.#pages.delete(request);
    if (!rows.length) {
      this.#reads.emptyPages++;
      return;
    }
    const page = hash('sha256',rows.map(row => row.id + ':' + (row.editDate ?? 0)).join(','));
    if (page === previous) this.#reads.repeatedPages++;
    if (this.#pages.size >= 512) this.#pages.delete(this.#pages.keys().next().value!);
    this.#pages.set(request,page);
  }

  constructor(now = Date.now) { this.#now = now; this.#started = now(); }

  sharedRead() { this.#usage.sharedReads++; }

  async track<T>(method: string, schedule: (dispatch: (signal: AbortSignal) => Promise<T>) => Promise<T>,
    send: (signal: AbortSignal) => Promise<T>, workload?: () => RequestPriority) {
    const queuedAt = this.#now();
    if (this.#queued++ === 0) this.#busySince = queuedAt;
    let dispatched = false;
    try {
      return await schedule(async signal => {
        dispatched = true;
        const started = this.#now();
        this.#leaveQueue(started);
        const bucket = this.#bucket(started);
        bucket.requests++;
        this.#second(started).requests5m++;
        if (started > queuedAt) bucket.queuedRequests++;
        bucket.queueMs += Math.max(0, started - queuedAt);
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
          const finished = this.#now();
          const elapsed = Math.max(0, finished - started);
          const response = this.#bucket(finished);
          response.responses++;
          response.responseMs += elapsed;
          this.#elapsed += elapsed;
          this.#finished++;
        }
      });
    } finally {
      if (!dispatched) this.#leaveQueue(this.#now());
    }
  }

  flood(method: string) {
    const counts = this.#methods.get(method);
    if (counts) counts.floodWaits++;
    this.#waits++;
  }

  summary() {
    return { queued: this.#queued, ...this.#volume.totals(this.#now()), ...this.pacing?.(), ...this.#reads,
      usage: { ...this.#usage, averageQueueMs: Math.round(this.#queueMs / Math.max(1, this.#dispatched)) },
      averageMs: Math.round(this.#elapsed / Math.max(1, this.#finished)), floodWaits: this.#waits,
      methods: Array.from(this.#methods.values(), counts => ({ ...counts })).sort((a, b) => b.requests - a.requests) };
  }
}
