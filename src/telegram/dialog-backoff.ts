import { dialogReadBackoff as policy } from '../config/telegram.js';
import { transientReason } from './read-failures.ts';

// One per account queue. Count failed RPCs, never the number of subscribers.
export class DialogBackoff {
  #delay = 0;
  #until = 0;

  readyAt = () => this.#until;

  failure(error: unknown) {
    const reason = transientReason(error);
    if (!reason) return;
    const limit = reason === 'RPC_CALL_FAIL' ? policy.rpcFailureMaxMs : policy.maxMs;
    this.#delay = Math.min(limit, this.#delay * 2 || policy.initialMs);
    this.#until = performance.now() + this.#delay;
  }

  success() {
    this.#delay = 0;
    this.#until = 0;
  }
}
