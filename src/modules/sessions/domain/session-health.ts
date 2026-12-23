import { RpcActivity } from './rpc-activity.ts';
import { DiscussionProgress } from '../../matches/domain/discussion-progress.ts';

export type Reading = 'current' | 'visitor' | 'paused' | 'unavailable' | 'protected' | 'error' | 'checking' | 'lagging';
type Chat = { state: Reading; expires?: number | undefined; checked: number };
type SweepMetrics = {
  sweepRequests: number;
  discussionChannels: number;
  deferredDiscussions: number;
  idleForums: number;
  idleDiscussions: number;
};
const iso = (time: number) => new Date(time).toISOString();

// One instance per verified connection. No message bodies, credentials or invite links.
export class SessionHealth {
  readonly discussions = new DiscussionProgress();
  readonly #timelines = new Map<string, { top: number; cursor: number }>();

  timeline(id: string, top: number, pending: boolean) {
    this.#timelines.set(id, { top, cursor: pending ? this.#timelines.get(id)?.cursor ?? 0 : top });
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
  commentsState(id: string) { return this.#comments.get(id); }
  comments(id: string, state: Reading) { this.#comments.set(id, state); }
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
    this.rpc = new RpcActivity(now);
    this.#now = now;
    this.#staleMs = staleMs;
    this.lastRequest = this.#lastProgress = now();
  }

  request() { this.lastRequest = this.#now(); this.probeFailures = 0; }
  message() { this.#lastMessage = this.#now(); }
  processed(matched: boolean) { this.#checked++; if (matched) this.#matched++; }
  wait(ms: number) { this.#waitUntil = Math.max(this.#waitUntil, this.#now() + ms); }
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
    const behind = this.#phase === 'current' && this.hasBacklog;
    const collectionState = !hasRules ? 'no_rules' : this.waiting ? 'waiting' : stale ? 'stale' : behind ? 'lagging' : this.#phase;
    return { rpcActivity: this.rpc.summary(), collectionState, failedChats, ...this.#sweep,
      checkedMessages: this.#checked, matchedMessages: this.#matched,
      lastRequestAt: iso(this.lastRequest),
      ...(this.#lastMessage && { lastMessageAt: iso(this.#lastMessage) }),
      ...(this.#lastSweep && { lastSweepAt: iso(this.#lastSweep) }),
      ...(this.waiting && { waitUntil: iso(this.#waitUntil) }) };
  }
}
