import type { UnreadWaitStore } from '../modules/matches/ports/history.ts';
import { logEvent } from '../shared/logger.ts';
import { GroupOperationError } from './group-errors.js';

type Deadline = { until: number; pending: boolean; retryAt: number };
const writeRetryMs = 1000;

export function waitError(seconds: number) {
  return Object.assign(new GroupOperationError('RESOURCE_EXHAUSTED', undefined, seconds), { managedWait: true });
}

// A late RPC may finish after the next connection has already joined the dispatcher.
// Keep the deadline on the identity, independently of the lifetime of either client.
export class AccountWaits {
  readonly #store: Pick<UnreadWaitStore, 'postpone'>;
  readonly #deadlines = new Map<string, Deadline>();
  #sweepAt = 0;

  constructor(store: Pick<UnreadWaitStore, 'postpone'>) { this.#store = store; }

  remaining(id: string) {
    const entry = this.#deadlines.get(id);
    if (!entry) return 0;
    const ms = entry.until - Date.now();
    if (ms > 0) return ms;
    this.#deadlines.delete(id);
    return 0;
  }

  check(id: string) {
    const ms = this.remaining(id);
    if (ms) throw waitError(Math.ceil(ms / 1000));
  }

  extend(id: string, ms: number, pending = false) {
    const now = Date.now();
    if (now >= this.#sweepAt) {
      for (const [key, entry] of this.#deadlines) if (entry.until <= now) this.#deadlines.delete(key);
      this.#sweepAt = now + 60000;
    }
    const until = now + ms;
    if (until > (this.#deadlines.get(id)?.until ?? 0)) {
      this.#deadlines.set(id, { until, pending, retryAt: 0 });
    }
  }

  async persist(id: string) {
    const entry = this.#deadlines.get(id);
    if (!entry?.pending || entry.retryAt > Date.now()) return;
    const seconds = Math.ceil(this.remaining(id) / 1000);
    if (!seconds) return;
    entry.retryAt = Infinity;
    try {
      const stored = await this.#store.postpone(id, seconds);
      entry.pending = false;
      if (stored) this.extend(id, stored.remainingMs);
      return stored?.retryAt;
    } catch {
      entry.retryAt = Date.now() + writeRetryMs;
      logEvent('telegram.wait.failed');
    }
  }

  async block(id: string, seconds: number) {
    this.extend(id, seconds * 1000, true);
    const until = this.#deadlines.get(id)!.until;
    return await this.persist(id) ?? new Date(until).toISOString();
  }
}
