export type Reading = 'current' | 'visitor' | 'paused' | 'unavailable' | 'protected' | 'error' | 'checking';
type Chat = { state: Reading; expires?: number | undefined; checked: number };
const iso = (time: number) => new Date(time).toISOString();

// One instance per verified connection. No message bodies, credentials or invite links.
export class SessionHealth {
  #now;
  #staleMs;
  #chats = new Map<string, Chat>();
  #seen = new Set<string>();
  #lastSweep = 0;
  #lastMessage = 0;
  #lastProgress: number;
  #phase: 'pending' | 'scanning' | 'current' | 'error' = 'pending';
  #waitUntil = 0;
  #checked = 0;
  #matched = 0;
  lastRequest: number;
  probeFailures = 0;

  constructor(staleMs: number, now = Date.now) {
    this.#now = now;
    this.#staleMs = staleMs;
    this.lastRequest = this.#lastProgress = now();
  }

  request() { this.lastRequest = this.#now(); this.probeFailures = 0; }
  message() { this.#lastMessage = this.#now(); }
  processed(matched: boolean) { this.#checked++; if (matched) this.#matched++; }
  wait(ms: number) { this.#waitUntil = Math.max(this.#waitUntil, this.#now() + ms); }
  get waiting() { return this.#waitUntil > this.#now(); }
  begin() { this.#phase = 'scanning'; this.#seen.clear(); this.#lastProgress = this.#now(); }
  fail() { this.#phase = 'error'; }
  finish() {
    this.#phase = 'current';
    this.#lastSweep = this.#lastProgress = this.#now();
    for (const id of this.#chats.keys()) if (!this.#seen.has(id)) this.#chats.delete(id);
  }

  chat(id: string, state: Reading, expires?: number) {
    this.#lastProgress = this.#now();
    if (this.#seen.has(id) && this.#chats.get(id)?.state === 'error') return;
    this.#seen.add(id);
    this.#chats.set(id, { state, expires, checked: this.#lastProgress });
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
    const collectionState = !hasRules ? 'no_rules' : this.waiting ? 'waiting' : stale ? 'stale' : this.#phase;
    return { collectionState, failedChats, checkedMessages: this.#checked, matchedMessages: this.#matched,
      lastRequestAt: iso(this.lastRequest),
      ...(this.#lastMessage && { lastMessageAt: iso(this.#lastMessage) }),
      ...(this.#lastSweep && { lastSweepAt: iso(this.#lastSweep) }),
      ...(this.waiting && { waitUntil: iso(this.#waitUntil) }) };
  }
}
