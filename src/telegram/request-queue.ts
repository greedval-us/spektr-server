import { GroupOperationError } from './group-errors.js';
import type { PrioritySource } from './types.ts';
import { RequestOrder } from './request-priority.ts';

type Task = { readyAt(): number; run(): Promise<void>; probe: boolean; priority: PrioritySource };

// Never preempt an active call. Reserve one waiting slot for a health probe.
export class RequestQueue {
  readonly #waiting = new Set<Task>();
  #running = false;
  #armedAt = Infinity;
  #timer: NodeJS.Timeout | undefined;
  readonly #order = new RequestOrder();
  readonly #capacity: number;

  constructor(capacity: number) { this.#capacity = capacity; }

  #hasRoom(probe: boolean) {
    if (this.#waiting.size < this.#capacity) return true;
    if (this.#waiting.size > this.#capacity) return false;
    return probe || Array.from(this.#waiting).some(item => item.probe);
  }

  enqueue<T>(method: string, signal: AbortSignal, work: () => Promise<T>, priority: PrioritySource = 'background',
    readyAt: () => number = () => 0): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const probe = method === 'updates.GetState';
    if (!this.#hasRoom(probe)) {
      return Promise.reject(new GroupOperationError('UNAVAILABLE'));
    }
    const result = Promise.withResolvers<T>();
    const cancel = () => {
      if (!this.#waiting.delete(task)) return;
      if (!this.#waiting.size) this.#disarm();
      result.reject(signal.reason);
    };
    const task: Task = { probe, priority, readyAt, async run() {
      signal.removeEventListener('abort', cancel);
      try { result.resolve(await work()); }
      catch (error) { result.reject(error); }
    } };
    signal.addEventListener('abort', cancel, { once: true });
    this.#waiting.add(task);
    if (!this.#running && readyAt() < this.#armedAt) void this.#drain();
    return result.promise;
  }

  #disarm() {
    clearTimeout(this.#timer);
    this.#armedAt = Infinity;
  }

  async #drain() {
    this.#disarm();
    this.#running = true;
    while (this.#waiting.size) {
      const now = performance.now();
      const task = this.#order.take(this.#waiting, item => item.readyAt() <= now);
      if (!task) {
        if (!this.#waiting.size) break;
        const earliest = Math.min(...Array.from(this.#waiting, item => item.readyAt()));
        this.#armedAt = earliest;
        this.#timer = setTimeout(() => void this.#drain(), Math.ceil(earliest - now));
        break;
      }
      await task.run();
    }
    this.#running = false;
  }
}
