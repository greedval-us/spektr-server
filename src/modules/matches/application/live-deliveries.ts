type AccountWork = { count: number; byMessage: Map<string, Promise<void>> };

// A slow lookup for the original message must finish before applying its edits.
// Unrelated messages, including messages in the same chat, can run concurrently.
export class LiveDeliveries<Account extends object> {
  readonly #accounts = new WeakMap<Account, AccountWork>();
  readonly #pending = new Set<Promise<void>>();
  readonly #perAccount: number;
  readonly #total: number;
  #active = 0;

  constructor(perAccount: number, total: number) {
    this.#perAccount = perAccount;
    this.#total = total;
  }

  busy(account: Account) {
    return this.#active >= this.#total || (this.#accounts.get(account)?.count ?? 0) >= this.#perAccount;
  }

  run<T>(account: Account, key: string, prepared: Promise<T>, deliver: (value: T) => Promise<void>) {
    const state = this.#accounts.get(account) ?? { count: 0, byMessage: new Map<string, Promise<void>>() };
    this.#accounts.set(account, state);
    state.count++;
    this.#active++;
    const previous = state.byMessage.get(key);
    // Persist the coordinates immediately, even if an earlier version is still
    // waiting for Telegram. A failure must not let the next edit overtake it.
    const work = Promise.allSettled([previous, prepared]).then(([, result]) => {
      if (result.status === 'rejected') throw result.reason;
      return deliver(result.value);
    }).finally(() => {
      if (state.byMessage.get(key) === work) state.byMessage.delete(key);
      state.count--;
      this.#active--;
    });
    state.byMessage.set(key, work);
    return this.track(work);
  }

  // Overflow writes use their own database queue but also belong to shutdown.
  track(work: Promise<void>) {
    this.#pending.add(work);
    return work.finally(() => this.#pending.delete(work));
  }

  drain() { return Promise.allSettled(this.#pending); }
}
