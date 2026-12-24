import type { WriteLoad } from '../../application/write-load.ts';

type Limits = { rows: number; bytes?: number };
type Options = { key?: string; bytes?: number };
type Write<T> = { queued: number; value: T; options: Options; result: PromiseWithResolvers<void> };

// Split only definite data or constraint failures. Losing the connection
// during COMMIT leaves the outcome unknown and must not trigger a replay.
function rowFailure(error: unknown) {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' &&
    /^(22|23)[0-9A-Z]{3}$/.test(error.code);
}

// One active database operation per writer. A caller owns its promise until
// the entire transaction commits, including any deferred constraints.
export class WriteBatch<T> {
  readonly #limits: Limits;
  readonly #write: (values: T[]) => Promise<void>;
  readonly #waiting: Write<T>[] = [];
  readonly #load: WriteLoad | undefined;
  #running = false;

  constructor(limits: Limits, write: (values: T[]) => Promise<void>, load?: WriteLoad) {
    this.#limits = limits;
    this.#write = write;
    this.#load = load;
  }

  add(value: T, options: Options = {}) {
    const result = Promise.withResolvers<void>();
    this.#load?.admit(options.bytes ?? 0);
    this.#waiting.push({ value, options, result, queued: performance.now() });
    if (!this.#running) {
      this.#running = true;
      setImmediate(() => { void this.#flush(); });
    }
    return result.promise;
  }

  #take() {
    const keys = new Set<string>();
    let bytes = 0, count = 0;
    for (const { options: { key, bytes: size = 0 } } of this.#waiting) {
      // PostgreSQL cannot update the same conflict key twice in one INSERT.
      if (key !== undefined && keys.has(key)) break;
      if (count && bytes + size > (this.#limits.bytes ?? Infinity)) break;
      if (key !== undefined) keys.add(key);
      bytes += size;
      if (++count >= this.#limits.rows) break;
    }
    return this.#waiting.splice(0, count);
  }

  async #commit(batch: Write<T>[]): Promise<void> {
    const started = performance.now();
    const bytes = batch.reduce((sum, item) => sum + (item.options.bytes ?? 0), 0);
    try {
      await this.#write(batch.map(item => item.value));
      this.#load?.waiting.add(started - batch[0]!.queued);
      this.#load?.finish(batch.length, bytes, performance.now() - started, true);
      for (const item of batch) item.result.resolve();
    } catch (error) {
      if (batch.length > 1 && rowFailure(error)) {
        const middle = Math.floor(batch.length / 2);
        await this.#commit(batch.slice(0, middle));
        await this.#commit(batch.slice(middle));
      } else {
        this.#load?.waiting.add(started - batch[0]!.queued);
        this.#load?.finish(batch.length, bytes, performance.now() - started, false);
        for (const item of batch) item.result.reject(error);
      }
    }
  }

  async #flush() {
    while (this.#waiting.length) await this.#commit(this.#take());
    this.#running = false;
  }
}
