import { GroupOperationError } from './group-errors.js';
import type { PrioritySource } from './types.ts';
import { RequestOrder } from './request-priority.ts';

type Task = { run(): Promise<void>; probe: boolean; priority: PrioritySource };

// Never preempt an active call. Reserve one waiting slot for a health probe.
export class RequestQueue {
  readonly #waiting: Task[] = [];
  #running = false;
  readonly #order = new RequestOrder();
  readonly #capacity: number;

  constructor(capacity: number) { this.#capacity = capacity; }

  enqueue<T>(method: string, signal: AbortSignal, work: () => Promise<T>, priority: PrioritySource = 'background'): Promise<T> {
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
      result.reject(signal.reason);
    };
    const task: Task = { probe, priority, async run() {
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
    this.#running = true;
    while (this.#waiting.length) {
      const task = this.#order.take(this.#waiting);
      if (!task) break;
      await task.run();
    }
    this.#running = false;
  }
}
