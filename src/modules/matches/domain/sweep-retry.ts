type Timing = { retryMs: number; maxRetryMs?: number; retryJitter?: number; readRetryMs?: number };

export class SweepRetry {
  readonly #timing: Timing;
  readonly #random: () => number;
  #failures = 0;

  constructor(timing: Timing, random = Math.random) {
    this.#timing = timing;
    this.#random = random;
  }

  reset() { this.#failures = 0; }

  readDelay() {
    return Math.round((this.#timing.readRetryMs ?? 0) * (1 + this.#random()));
  }

  nextDelay() {
    const { retryMs, maxRetryMs = retryMs, retryJitter = 0 } = this.#timing;
    const base = Math.min(maxRetryMs, retryMs * 2 ** Math.min(this.#failures++, 20));
    // Keep accounts staggered even when the exponential delay reaches the cap.
    const low = Math.max(retryMs, Math.min(base, maxRetryMs / (1 + retryJitter)));
    return Math.min(maxRetryMs, Math.round(low * (1 + retryJitter * this.#random())));
  }
}
