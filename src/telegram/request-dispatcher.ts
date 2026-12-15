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
  dispatch(): void;
};

// The local queue submits one candidate per account. Only starts are paced:
// another account can use the next slot even if this RPC has not finished.
export class RequestDispatcher {
  readonly #gapMs: number;
  readonly #waiting: Candidate[] = [];
  readonly #order = new RequestOrder();
  #next = 0;
  #timer: NodeJS.Timeout | undefined;
  #armedAt = Infinity;
  #dispatching = false;

  constructor(gapMs: number) { this.#gapMs = gapMs; }

  submit<T>({ readyAt, signal, method, priority = 'background', check }: Submission, start: (now: number) => Promise<T>) {
    signal.throwIfAborted();
    const earliest = Math.max(readyAt, this.#next);
    if (earliest > performance.now()) {
      check?.();
      signal.throwIfAborted();
    }
    const result = Promise.withResolvers<T>();
    const cancel = () => {
      const index = this.#waiting.indexOf(task);
      if (index < 0) return;
      this.#waiting.splice(index, 1);
      result.reject(signal.reason);
      this.#pump();
    };
    const task: Candidate = { readyAt, probe: method === 'updates.GetState', priority, dispatch: () => {
      signal.removeEventListener('abort', cancel);
      try {
        check?.();
        signal.throwIfAborted();
        const now = performance.now();
        this.#next = now + this.#gapMs;
        result.resolve(start(now));
      } catch (error) { result.reject(error); }
    } };
    signal.addEventListener('abort', cancel, { once: true });
    this.#waiting.push(task);
    if (earliest < this.#armedAt) this.#pump();
    return result.promise;
  }

  #pump() {
    if (this.#dispatching) return;
    this.#dispatching = true;
    try {
      while (this.#waiting.length) {
        const now = performance.now();
        const task = now >= this.#next && this.#order.take(this.#waiting, item => item.readyAt <= now);
        if (!task) {
          const earliest = this.#waiting.reduce((at, item) => Math.min(at, item.readyAt), Infinity);
          this.#arm(Math.max(this.#next, earliest));
          return;
        }
        task.dispatch();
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
