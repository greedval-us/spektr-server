import { telegramPacing as policy } from '../config/telegram.js';

// A leaky bucket allows a short burst at the base rate, then converges on
// the sustained interval. Quiet periods replenish credit, never the base gap.
export class AccountPace {
  readonly #base: number;
  readonly #sustained: number;
  readonly #credit: number;
  #last = -Infinity;
  #steadyAt = 0;
  #factor = 1;
  #successes = 0;

  constructor(baseMs: number) {
    this.#base = baseMs;
    this.#sustained = baseMs * policy.sustainedFactor;
    this.#credit = (policy.burstRequests - 1) * (this.#sustained - baseMs);
  }

  get readyAt() {
    return Math.max(this.#last + this.#base * this.#factor, this.#steadyAt - this.#credit);
  }

  snapshot() {
    const gap = performance.now() < this.readyAt ? this.readyAt - this.#last : this.#base * this.#factor;
    return { accountGapMs: Math.round(gap), recovering: this.#factor > 1 };
  }

  started(now: number) {
    this.#last = now;
    this.#steadyAt = Math.max(this.#steadyAt, now) + this.#sustained;
  }

  flood() {
    this.#factor = Math.min(this.#factor * 2, policy.maxRecoveryFactor);
    this.#successes = 0;
  }

  restoreWait() {
    if (this.#factor === 1) this.flood();
  }

  success() {
    if (this.#factor === 1 || ++this.#successes < policy.recoverySuccesses) return;
    this.#factor /= 2;
    this.#successes = 0;
  }
}

// SessionRegistry allows one verified connection per Telegram identity.
// Keep just its pacing state on a short disconnect, never the client or signal.
export class AccountPaces {
  readonly #recent = new Map<string, { pace: AccountPace; expires: number }>();
  readonly #base: number;

  constructor(baseMs: number) { this.#base = baseMs; }

  connect(id: string, closed: AbortSignal) {
    const now = performance.now();
    for (const [key, entry] of this.#recent) {
      if (entry.expires > now) break;
      this.#recent.delete(key);
    }
    const pace = this.#recent.get(id)?.pace ?? new AccountPace(this.#base);
    this.#recent.delete(id);
    closed.addEventListener('abort', () => {
      this.#recent.set(id, { pace, expires: performance.now() + policy.reconnectRetentionMs });
    }, { once: true });
    return pace;
  }
}
