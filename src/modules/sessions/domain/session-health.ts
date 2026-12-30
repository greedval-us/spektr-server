import { RollingVolume } from './rolling-volume.ts';
import { RpcActivity } from './rpc-activity.ts';
import { discussionProjection } from './discussion-projection.ts';
import { DiscussionProgress } from '../../matches/domain/discussion-progress.ts';
import { discussionSchedule } from '../../../config/telegram.js';

export type Reading = 'current' | 'visitor' | 'paused' | 'unavailable' | 'protected' | 'error' | 'checking' | 'lagging' | 'pending';
type Chat = { state: Reading; expires?: number | undefined; checked: number };
type SweepMetrics = {
  sweepRequests: number;
  discussionChannels: number;
  deferredDiscussions: number;
  idleForums: number;
  idleDiscussions: number;
};
const iso = (time: number) => new Date(time).toISOString();
type Interval = { from: number; to: number };
type Observation = {
  since: number; counter: boolean; notification?: number; unavailable?: boolean;
  checked?: boolean; gaps?: Interval[];
};

// Only intervals covering a full five-minute deadline can explain a missed target.
// At most 18 such disjoint intervals end in a 90-minute report window.
function remember(intervals: Interval[], from: number, to: number) {
  if (to - from < 300000) return;
  intervals.push({ from, to });
  if (intervals.length > 19) intervals.shift();
}

// One instance per verified connection. No message bodies, credentials or invite links.
export class SessionHealth {
  readonly discussions: DiscussionProgress;
  readonly #volume = new RollingVolume();
  #plan: { load: number; planned: number; reason: string; nextSeconds?: number } | undefined;

  allocation(plan: { load: number; planned: number; reason: string; nextSeconds?: number }) { this.#plan = plan; }

  workload() {
    const { hour, day } = this.#volume.totals(this.#now());
    const rpc = this.rpc.summary();
    const admission = this.rpc.admission?.();
    const discussions = this.discussions.summary();
    const coverage = this.discussionCoverage();
    return {
      pressure: this.rpc.pressure?.() ?? 'normal',
      ...admission,
      ...(rpc.accountGapMs !== undefined && { accountGapMs: rpc.accountGapMs }),
      ...(coverage && {
        monitoredChannels: coverage.total, atRisk: coverage.atRisk, overdue300s: coverage.unchecked300s,
        observedSeconds: coverage.observedSeconds,
        ...(coverage.oldestUncheckedSeconds !== undefined && { oldestUncheckedSeconds: coverage.oldestUncheckedSeconds }),
        requests5m: coverage.requests5m, freshChecks5m: coverage.freshChecks5m,
        ...(coverage.sweepSeconds !== undefined && { sweepSeconds: coverage.sweepSeconds }),
        ...(coverage.capacity !== undefined && { capacity: coverage.capacity }),
        ...(coverage.requestsPerFreshCheck !== undefined && { requestsPerFreshCheck: coverage.requestsPerFreshCheck }),
      }),
      recovering: rpc.recovering ?? false,
      queueMs: Math.max(rpc.usage.averageQueueMs, this.rpc.waitTimes.snapshot()?.p90Ms ?? 0),
      rpcMs: rpc.averageMs,
      stalled: discussions.stalledDiscussions ?? 0,
      warming: !this.#lastSweep,
      fresh: discussions.freshCommentSeconds ?? 0,
      ...(this.#sweep && { discussions: this.#sweep.discussionChannels, deferred: this.#sweep.deferredDiscussions }),
      requests: Math.max(rpc.hour, rpc.day / 24),
      messages: Math.max(hour, day / 24),
      delay: discussions.commentLagSeconds ?? 0,
      suspended: this.waiting || this.#phase === 'error' || this.#now() - this.#lastProgress > this.#staleMs,
    };
  }
  readonly #timelines = new Map<string, { top: number; cursor: number }>();

  timeline(id: string, top: number, pending: boolean) {
    const previous = this.#timelines.get(id);
    // A quiet chat can receive a message hours after its last fully read page.
    const partial = previous && previous.top > previous.cursor ? previous.cursor : 0;
    this.#timelines.set(id, { top, cursor: pending ? partial : top });
  }

  timelinePage(id: string, date: number, more: boolean) {
    const row = this.#timelines.get(id);
    if (row) row.cursor = more ? date : row.top;
  }

  historyLag(id: string) {
    const row = this.#timelines.get(id);
    return row?.top && row.cursor ? Math.max(0, row.top - row.cursor) : undefined;
  }
  readonly rpc: RpcActivity;
  #now;
  #staleMs;
  #chats = new Map<string, Chat>();
  #successful = new Map<string, number>();
  #seen = new Set<string>();
  #lastSweep = 0;
  #lastMessage = 0;
  #lastProgress: number;
  #phase: 'pending' | 'scanning' | 'current' | 'error' = 'pending';
  #waitUntil = 0;
  #checked = 0;
  #matched = 0;
  #sweep: SweepMetrics | undefined;
  #comments = new Map<string, Reading>();
  readonly #coverage = new Map<string, Observation>();
  readonly #waits: Interval[] = [];
  #waitFrom = 0;
  readonly #earlyNotifications = new Map<string, number>();
  #indexed = false;

  // Snapshot only scalar coverage information before the rotation removes
  // quiet dialogs. A partial scan cannot prove an unseen channel disappeared.
  discussionIndex(discussions: ReadonlyMap<string, { entity: { noforwards?: boolean | undefined } }>,
    heads: ReadonlyMap<string, unknown>, stalled: boolean) {
    const now = this.#now();
    if (!stalled) {
      this.#indexed = true;
      for (const id of this.#coverage.keys()) if (!discussions.has(id)) this.#coverage.delete(id);
    }
    for (const [id, { entity }] of discussions) {
      if (entity.noforwards) {
        this.#coverage.delete(id);
        continue;
      }
      const row = this.#coverage.get(id) ?? { since: now, counter: false };
      row.counter = heads.has(id);
      const early = this.#earlyNotifications.get(id);
      if (early !== undefined) row.notification = early;
      this.#coverage.set(id, row);
      this.#earlyNotifications.delete(id);
    }
    if (!stalled) this.#earlyNotifications.clear();
  }

  discussionNotification(id: string) {
    const row = this.#coverage.get(id);
    if (row) row.notification = this.#now();
    else {
      // Push can precede the first dialog index after connection.
      this.#earlyNotifications.set(id, this.#now());
      if (this.#earlyNotifications.size > discussionSchedule.maxPendingPostUpdates) {
        this.#earlyNotifications.delete(this.#earlyNotifications.keys().next().value!);
      }
    }
  }

  discussionCheck(id: string, requests: number, fresh: boolean) {
    const row = this.#coverage.get(id);
    if (!row) return;
    const now = this.#now();
    this.rpc.discussionCheck(requests, fresh, fresh && row.checked ? now - row.since : undefined);
    if (fresh) {
      if (now - row.since >= 300000) remember(row.gaps ??= [], row.since, now);
      row.since = now;
      row.checked = true;
      row.unavailable = false;
    }
  }

  delayEvidence(channel: string, sent: number, limit: number) {
    const covers = ({ from, to }: Interval) => from <= sent && to >= sent + limit;
    if (this.#waits.some(covers) || covers({ from: this.#waitFrom, to: this.#waitUntil })) return 'waiting';
    const row = this.#coverage.get(channel);
    if (row && (row.gaps?.some(covers) || covers({ from: row.since, to: this.#now() }))) return 'unchecked';
    return 'unknown';
  }

  discussionCoverage() {
    if (!this.#indexed) return;
    const now = this.#now();
    const ages = [];
    const coverage = { total: 0, withoutCounters: 0, withoutNotifications: 0,
      unchecked3m: 0, unchecked5m: 0, unchecked10m: 0, unchecked15m: 0,
      unchecked180s: 0, unchecked210s: 0, unchecked240s: 0, unchecked300s: 0, unchecked1800s: 0 };
    for (const row of this.#coverage.values()) {
      if (row.unavailable) continue;
      coverage.total++;
      if (!row.counter) coverage.withoutCounters++;
      if (row.notification === undefined || row.notification > now || now - row.notification >= 3_600_000) {
        coverage.withoutNotifications++;
      }
      const elapsed = Math.max(0, now - row.since);
      ages.push(elapsed / 1000);
      if (elapsed > 180_000) coverage.unchecked180s++;
      if (elapsed > 210_000) coverage.unchecked210s++;
      if (elapsed > 240_000) coverage.unchecked240s++;
      if (elapsed > 300_000) coverage.unchecked300s++;
      if (elapsed > 1_800_000) coverage.unchecked1800s++;
      if (elapsed >= 180_000) coverage.unchecked3m++;
      if (elapsed >= 300_000) coverage.unchecked5m++;
      if (elapsed >= 600_000) coverage.unchecked10m++;
      if (elapsed >= 900_000) coverage.unchecked15m++;
    }
    const hour = this.rpc.hour();
    const recent = this.rpc.recent();
    const projection = discussionProjection({
      ...recent, ages, observedSeconds: hour.observedSeconds, waitSeconds: Math.max(0, this.#waitUntil - now) / 1000,
      stale: this.#phase === 'error' || now - this.#lastProgress > this.#staleMs,
      recovering: Boolean(this.discussions.summary().recoveringDiscussions),
      pressure: this.rpc.pressure?.() ?? 'normal', admission: this.rpc.admission?.(), pacing: this.rpc.pacing?.(),
    });
    return { ...coverage, ...hour, ...recent, ...projection };
  }

  commentsState(id: string) { return this.#comments.get(id); }
  comments(id: string, state: Reading) {
    this.#comments.set(id, state);
    const row = this.#coverage.get(id);
    if (row && (state === 'unavailable' || state === 'protected' || state === 'paused')) row.unavailable = true;
  }
  #requests = new Set<string>();
  prioritize(id: string) { this.#requests.add(id); }
  takeRequests() {
    const requests = this.#requests;
    this.#requests = new Set();
    return requests;
  }
  lastRequest: number;
  probeFailures = 0;

  constructor(staleMs: number, now = Date.now) {
    this.discussions = new DiscussionProgress(now);
    this.rpc = new RpcActivity(now);
    this.#now = now;
    this.#staleMs = staleMs;
    this.lastRequest = this.#lastProgress = now();
  }

  request() { this.lastRequest = this.#now(); this.probeFailures = 0; }
  message() { this.#lastMessage = this.#now(); }
  processed(matched: boolean) {
    this.#volume.add(this.#now());
    this.#checked++;
    if (matched) this.#matched++;
  }
  wait(ms: number) {
    const now = this.#now();
    if (now > this.#waitUntil) {
      remember(this.#waits, this.#waitFrom, this.#waitUntil);
      this.#waitFrom = now;
    }
    this.#waitUntil = Math.max(this.#waitUntil, now + ms);
  }
  get stalled() { return this.#phase === 'scanning' && !this.waiting && this.#now() - this.#lastProgress > this.#staleMs; }
  progress() { this.#lastProgress = this.#now(); }
  get waiting() { return this.#waitUntil > this.#now(); }
  begin() { this.#phase = 'scanning'; this.#seen.clear(); this.#comments.clear(); this.#lastProgress = this.#now(); }
  fail() { this.#phase = 'error'; }
  #replyBacklog = false;
  recordSweep(metrics: SweepMetrics, replyBacklog = false) {
    this.#sweep = { ...metrics };
    this.#replyBacklog = replyBacklog;
  }
  get hasBacklog() {
    return this.#replyBacklog || !!this.#sweep?.deferredDiscussions ||
      Array.from(this.#chats.values()).some(chat => chat.state === 'lagging' || chat.state === 'checking');
  }

  finish() {
    this.#phase = 'current';
    this.#lastSweep = this.#lastProgress = this.#now();
    for (const id of this.#chats.keys()) if (!this.#seen.has(id)) {
      this.#chats.delete(id);
      this.#successful.delete(id);
      this.#timelines.delete(id);
    }
  }

  // Keep the actual check timestamp when an unchanged forum skips topic enumeration.
  retain(id: string) { this.#seen.add(id); }

  chat(id: string, state: Reading, expires?: number) {
    this.#lastProgress = this.#now();
    if (this.#seen.has(id) && this.#chats.get(id)?.state === 'error') return;
    if (this.#seen.has(id) && this.#chats.get(id)?.state === 'lagging' && state !== 'error') return;
    if (state === 'current' || state === 'visitor') this.#successful.set(id, this.#lastProgress);
    this.#seen.add(id);
    this.#chats.set(id, { state, expires, checked: this.#lastProgress });
  }

  checkedAt(id: string) {
    const time = this.#successful.get(id);
    return time ? iso(time) : '';
  }

  reading(id: string) {
    const row = this.#chats.get(id);
    if (!row) return 'pending';
    if (row.expires !== undefined && row.expires * 1000 <= this.#now()) return 'unavailable';
    return this.#now() - row.checked > this.#staleMs ? 'stale' : row.state;
  }

  summary(hasRules: boolean) {
    let failedChats = 0;
    for (const row of this.#chats.values()) if (row.state === 'error') failedChats++;
    const stale = this.#now() - this.#lastProgress > this.#staleMs;
    const discussions = this.discussions.summary();
    const behind = this.#phase === 'current' && (this.#replyBacklog ||
      discussions.recoveringDiscussions || Array.from(this.#chats.values()).some(chat => chat.state === 'lagging'));
    const collectionState = !hasRules ? 'no_rules' : this.waiting ? 'waiting' : stale ? 'stale' : behind ? 'lagging' : this.#phase;
    const requestWait = this.rpc.waitTimes.snapshot();
    const admission = this.rpc.admission?.();
    return { ...(requestWait && { requestWait }), rpcActivity: this.rpc.summary(), collectionState, failedChats, ...this.#sweep,
      ...(admission && { schedulerSparePercent: admission.schedulerSparePercent, localQueueP90Ms: admission.localQueueP90Ms }),
      ...discussions,
      ...(this.#plan && { assignmentLoad: this.#plan.load, plannedGroups: this.#plan.planned, assignmentReason: this.#plan.reason,
        nextAssignmentSeconds: this.#plan.nextSeconds }),
      checkedMessages: this.#checked, matchedMessages: this.#matched,
      lastRequestAt: iso(this.lastRequest),
      ...(this.#lastMessage && { lastMessageAt: iso(this.#lastMessage) }),
      ...(this.#lastSweep && { lastSweepAt: iso(this.#lastSweep) }),
      ...(this.waiting && { waitUntil: iso(this.#waitUntil) }) };
  }
}
