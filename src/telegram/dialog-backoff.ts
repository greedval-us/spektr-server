import { dialogReadBackoff as policy } from '../config/telegram.js';
import { transientReason } from './read-failures.ts';

// One per account queue. Count failed RPCs, never the number of subscribers.
export class DialogBackoff {
  #delay = 0;
  #until = 0;

  readyAt = () => this.#until;

  failure(error: unknown) {
    if (!transientReason(error)) return;
    this.#delay = Math.min(policy.maxMs, this.#delay * 2 || policy.initialMs);
    this.#until = performance.now() + this.#delay;
  }

  success() {
    this.#delay = 0;
    this.#until = 0;
  }
}
