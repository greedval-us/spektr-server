import { dialogTimeoutBackoff as policy } from '../config/telegram.js';
import { safeError } from './group-errors.js';

// One per account queue. Count failed RPCs, never the number of subscribers.
export class DialogBackoff {
  #delay = 0;
  #until = 0;

  readyAt = () => this.#until;

  failure(error: unknown) {
    if (safeError(error).code !== 'DEADLINE_EXCEEDED') return;
    this.#delay = Math.min(policy.maxMs, this.#delay * 2 || policy.initialMs);
    this.#until = performance.now() + this.#delay;
  }

  success() {
    this.#delay = 0;
    this.#until = 0;
  }
}
