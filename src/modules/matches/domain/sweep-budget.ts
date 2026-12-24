// A fresh reply changes the high-water mark and makes the thread eligible immediately.
export class ThreadCooldown {
  #until = new Map<string, number>();

  postpone(key: string) {
    this.#until.delete(key);
    this.#until.set(key, Date.now() + 30 * 60_000);
    if (this.#until.size > 1024) {
      const oldest = this.#until.keys().next();
      if (!oldest.done) this.#until.delete(oldest.value);
    }
  }

  ready(key: string) { return (this.#until.get(key) ?? 0) <= Date.now(); }
}

// Admit whole pages so exhaustion never interrupts a write or advances an unfinished cursor.
export class SweepBudget {
  readonly unavailable = new Set<string>();
  readonly cooldown: ThreadCooldown;
  constructor(cooldown = new ThreadCooldown()) { this.cooldown = cooldown; }

  #history = 0;
  recentPages = 3;
  limitRecovery() { this.recentPages = 2; }
  #discussion = 0;
  #threads = 0;
  #paused = new Set<string>();
  postpone(channel: string) { this.#paused.add(channel); }
  postponed(channel: string) { return this.#paused.has(channel); }

  available(discussion: boolean) {
    return discussion ? this.#threads < 32 && this.#discussion < 96 : this.#history < 240;
  }

  request(discussion: boolean) {
    if (discussion) this.#discussion++;
    else this.#history++;
  }

  thread() { return this.#threads++ < 32; }
  // Reserve headroom for a more expensive page on the following pass.
  get canExpand() {
    return this.#history < 120 && this.#discussion <= 48 && this.#threads <= 16 && !this.unavailable.size;
  }

  get requests() { return this.#history + this.#discussion; }
}
