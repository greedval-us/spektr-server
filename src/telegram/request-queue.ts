import { GroupOperationError } from './group-errors.js';
import type { PrioritySource } from './types.ts';
import { RequestOrder } from './request-priority.ts';

type Task = { readyAt(): number; run(): Promise<void>; probe: boolean; priority: PrioritySource };

// Never preempt an active call. Reserve one waiting slot for a health probe.
export class RequestQueue {
  readonly #waiting: Task[] = [];
  #running = false;
  #timer: NodeJS.Timeout | undefined;
  readonly #order = new RequestOrder();
  readonly #capacity: number;

  constructor(capacity: number) { this.#capacity = capacity; }

  enqueue<T>(method: string, signal: AbortSignal, work: () => Promise<T>, priority: PrioritySource = 'background',
    readyAt: () => number = () => 0): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const probe = method === 'updates.GetState';
    if (this.#waiting.length >= this.#capacity + Number(probe)) {
      return Promise.reject(new GroupOperationError('UNAVAILABLE'));
    }
    const result = Promise.withResolvers<T>();
    const cancel = () => {
      const index = this.#waiting.indexOf(task);
      if (index < 0) return;
      this.#waiting.splice(index, 1);
      if (!this.#waiting.length) clearTimeout(this.#timer);
      result.reject(signal.reason);
    };
    const task: Task = { probe, priority, readyAt, async run() {
      signal.removeEventListener('abort', cancel);
      try { result.resolve(await work()); }
      catch (error) { result.reject(error); }
    } };
    signal.addEventListener('abort', cancel, { once: true });
    this.#waiting.push(task);
    if (!this.#running) void this.#drain();
    return result.promise;
  }

  async #drain() {
    clearTimeout(this.#timer);
    this.#running = true;
    while (this.#waiting.length) {
      const now = performance.now();
      const task = this.#order.take(this.#waiting, item => item.readyAt() <= now);
      if (!task) {
        if (!this.#waiting.length) break;
        const earliest = Math.min(...this.#waiting.map(item => item.readyAt()));
        this.#timer = setTimeout(() => void this.#drain(), Math.ceil(earliest - now));
        break;
      }
      await task.run();
    }
    this.#running = false;
  }
}
