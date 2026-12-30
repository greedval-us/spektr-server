import type { GlobalPace } from './global-pace.ts';
import { RequestOrder } from './request-priority.ts';
import type { PrioritySource } from './types.ts';

type Submission = {
  readyAt: number;
  signal: AbortSignal;
  method: string;
  priority: PrioritySource | undefined;
  check: (() => void) | undefined;
};

type Candidate = {
  readyAt: number;
  probe: boolean;
  priority: PrioritySource;
  dispatch(): boolean;
};

// The local queue submits one candidate per account. Only starts are paced:
// another account can use the next slot even if this RPC has not finished.
export class RequestDispatcher {
  readonly #pace: GlobalPace;
  readonly #waiting = new Set<Candidate>();
  readonly #order = new RequestOrder(true, () => performance.now(), 10 * 60_000);
  #timer: NodeJS.Timeout | undefined;
  #armedAt = Infinity;
  #dispatching = false;

  constructor(pace: GlobalPace) { this.#pace = pace; }

  submit<T>({ readyAt, signal, method, priority = 'background', check }: Submission, start: (now: number) => Promise<T>) {
    signal.throwIfAborted();
    const now = performance.now();
    const earliest = Math.max(readyAt, this.#pace.nextAt(now));
    if (earliest > now) {
      check?.();
      signal.throwIfAborted();
    }
    const result = Promise.withResolvers<T>();
    const cancel = () => {
      if (!this.#waiting.delete(task)) return;
      result.reject(signal.reason);
      // Removing a candidate can only move the next deadline later. A bulk
      // disconnect should not rescan every other account for each cancellation.
      if (!this.#waiting.size) this.#arm(Infinity);
    };
    const task: Candidate = { readyAt, probe: method === 'updates.GetState', priority, dispatch: () => {
      signal.removeEventListener('abort', cancel);
      try {
        check?.();
        signal.throwIfAborted();
      } catch (error) {
        result.reject(error);
        return false;
      }
      // Synchronous transport setup (including an event-loop stall) must
      // not consume the gap reserved after this dispatch.
      try { result.resolve(start(performance.now())); }
      catch (error) { result.reject(error); }
      finally { this.#pace.started(performance.now()); }
      return true;
    } };
    signal.addEventListener('abort', cancel, { once: true });
    this.#waiting.add(task);
    if (earliest < this.#armedAt) this.#pump();
    return result.promise;
  }

  #pump() {
    if (this.#dispatching) return;
    this.#dispatching = true;
    try {
      while (this.#waiting.size) {
        const now = performance.now();
        const next = this.#pace.nextAt(now);
        if (now >= next &&
            this.#order.take(this.#waiting, item => item.readyAt <= now, item => item.dispatch())) continue;
        // Stop at the first account that can use the next slot. If every
        // account is cooling down, sleep until the earliest account deadline.
        let earliest = Infinity;
        for (const item of this.#waiting) {
          earliest = Math.min(earliest, item.readyAt);
          if (earliest <= next) break;
        }
        earliest = Math.max(next, earliest);
        if (earliest <= now) continue; // A guard may have enqueued a new candidate.
        this.#arm(earliest);
        return;
      }
      this.#arm(Infinity);
    } finally { this.#dispatching = false; }
  }

  #arm(at: number) {
    if (this.#armedAt === at) return;
    clearTimeout(this.#timer);
    this.#armedAt = at;
    if (at === Infinity) return;
    this.#timer = setTimeout(() => {
      this.#armedAt = Infinity;
      this.#pump();
    }, Math.max(1, Math.ceil(at - performance.now())));
  }
}
