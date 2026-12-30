import { LatencyWindow } from '../../../shared/latency-window.ts';

type Thresholds = { rows: number; bytes?: number };

// Readers only need the ability to wait. They never own a database connection.
export interface ReadPressure {
  readonly paused: boolean;
  wait(signal: AbortSignal): Promise<void>;
}

export interface LocalResources {
  snapshot(remaining?: number): { cpuPercent?: number; deliveryWidth: number };
}

export class WriteLoad {
  readonly #rows: number;
  readonly #bytes: number;
  readonly #readers = new Set<() => void>();
  readonly waiting = new LatencyWindow();
  readonly duration = new LatencyWindow();
  #pendingRows = 0;
  #pendingBytes = 0;
  #committedRows = 0;
  #failedRows = 0;
  #batches = 0;
  #lastBatchMs = 0;
  #pauses = 0;
  #paused = false;

  constructor({ rows, bytes = Infinity }: Thresholds) {
    this.#rows = rows;
    this.#bytes = bytes;
  }

  get paused() { return this.#paused; }

  get busy() {
    return this.#paused || this.#pendingRows >= this.#rows / 2 || this.#pendingBytes >= this.#bytes / 2;
  }

  admit(bytes: number) {
    this.#pendingRows++;
    this.#pendingBytes += bytes;
    if (!this.#paused && (this.#pendingRows >= this.#rows || this.#pendingBytes >= this.#bytes)) {
      this.#paused = true;
      this.#pauses++;
    }
  }

  finish(rows: number, bytes: number, elapsedMs: number, committed: boolean) {
    this.#pendingRows -= rows;
    this.#pendingBytes -= bytes;
    this.duration.add(elapsedMs);
    this.#batches++;
    this.#lastBatchMs = Math.round(elapsedMs);
    if (committed) this.#committedRows += rows;
    else this.#failedRows += rows;
    // Hysteresis avoids waking every account after a single free slot.
    if (this.#paused && this.#pendingRows <= this.#rows / 2 && this.#pendingBytes <= this.#bytes / 2) {
      this.#paused = false;
      for (const resume of this.#readers) resume();
    }
  }

  wait(signal?: AbortSignal) {
    if (!this.#paused || signal?.aborted) return Promise.resolve();
    return new Promise<void>(resolve => {
      const resume = () => {
        this.#readers.delete(resume);
        signal?.removeEventListener('abort', resume);
        resolve();
      };
      this.#readers.add(resume);
      signal?.addEventListener('abort', resume, { once: true });
    });
  }

  snapshot() {
    return {
      waiting: this.waiting.snapshot() ?? null, duration: this.duration.snapshot() ?? null,
      paused: this.#paused, pendingRows: this.#pendingRows, pendingBytes: this.#pendingBytes,
      committedRows: this.#committedRows, failedRows: this.#failedRows, batches: this.#batches,
      lastBatchMs: this.#lastBatchMs, pauses: this.#pauses,
    };
  }
}

export class CollectionPressure implements ReadPressure {
  readonly #captures: WriteLoad;
  readonly #replies: WriteLoad;
  readonly resources?: LocalResources;

  constructor(captures: WriteLoad, replies: WriteLoad, resources?: LocalResources) {
    this.#captures = captures;
    this.#replies = replies;
    if (resources) this.resources = resources;
  }

  get paused() { return this.#captures.paused || this.#replies.paused; }

  // A backlog of retry markers alone should not divert more live edits to it.
  get live() { return this.#captures; }

  async wait(signal: AbortSignal) {
    while (this.paused && !signal.aborted) {
      await (this.#captures.paused ? this.#captures : this.#replies).wait(signal);
    }
  }

  snapshot() {
    return { captures: this.#captures.snapshot(), replies: this.#replies.snapshot() };
  }
}
