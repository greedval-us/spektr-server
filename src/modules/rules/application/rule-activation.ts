import type { RuleAdditions, RuleIndexManager } from './rule-index-manager.ts';

type Activation = { update: Promise<void>; settled: Promise<void> };

// A catalog write has already committed. Its result is independent of the
// activation result, but a delivery must wait for a current index.
export class RuleActivation {
  readonly #index: Pick<RuleIndexManager, 'refresh'>;
  readonly #onFailure: () => void;
  #applying: Activation | undefined;
  #stale = false;
  #retryAfter = 0;
  #retry: Promise<void> | undefined;

  constructor(index: Pick<RuleIndexManager, 'refresh'>, onFailure: () => void) {
    this.#index = index;
    this.#onFailure = onFailure;
  }

  get pending() {
    return this.#stale || !!this.#applying;
  }

  refresh = async () => {
    await this.#index.refresh();
    this.#stale = false;
  };

  committed = (changes?: RuleAdditions) => {
    const update = this.#index.refresh(changes);
    if (this.#applying?.update === update) return this.#applying.settled;
    const settled = update.then(() => { this.#stale = false; }, () => {
      this.#stale = true;
      this.#onFailure();
    }).finally(() => {
      if (this.#applying?.update === update) this.#applying = undefined;
    });
    this.#applying = { update, settled };
    return settled;
  };

  // Share a single recovery across accounts. A persistent outage must not
  // produce one catalog query per message or an unbounded delivery queue.
  wait() {
    if (this.#applying) return this.#applying.settled;
    if (this.#retry) return this.#retry;
    if (Date.now() < this.#retryAfter) return Promise.reject(new Error('Rule activation pending'));
    this.#retry = this.refresh().catch(error => {
      this.#retryAfter = Date.now() + 1000;
      throw error;
    }).finally(() => { this.#retry = undefined; });
    return this.#retry;
  }
}
