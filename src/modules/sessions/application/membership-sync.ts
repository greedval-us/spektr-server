import { telegramConfig } from '../../../config/telegram.js';
import type { Schedule } from '../ports/memberships.ts';
import { createMembershipScan, type ScanDependencies } from './membership-scan.ts';

const { membershipFreshnessMs, membershipRetryMs, membershipChangeDelayMs, membershipChangeGapMs } = telegramConfig;

type SyncOptions = ScanDependencies & {
  now: () => number;
  isOnline: () => boolean;
  schedule: Schedule;
  predecessor?: Promise<void>;
  onSynchronized?(): void;
};

function retryDelay(error: unknown) {
  const seconds = error && typeof error === 'object' && 'retryAfterSeconds' in error
    ? Number(error.retryAfterSeconds) : NaN;
  return Number.isFinite(seconds) ? Math.max(membershipRetryMs, seconds * 1000) : membershipRetryMs;
}

export class MembershipSync {
  readonly userId: string;
  readonly #scan: ReturnType<typeof createMembershipScan>;
  readonly #schedule: Schedule;
  readonly #now: SyncOptions['now'];
  readonly #current: SyncOptions['isOnline'];
  readonly #onSynchronized: SyncOptions['onSynchronized'];
  #predecessor: Promise<void> | undefined;
  #work: Promise<void> | undefined;
  #cancelTimer: (() => void) | undefined;
  #stopped = false;
  #changed = false;
  #nextChangeAt = 0;
  #retryAt = 0;
  #completedAt: number | null = null;

  constructor(options: SyncOptions) {
    this.userId = options.userId;
    this.#scan = createMembershipScan(options);
    this.#schedule = options.schedule;
    this.#now = options.now;
    this.#current = () => !this.#stopped && options.isOnline();
    this.#onSynchronized = options.onSynchronized;
    this.#predecessor = options.predecessor;
  }

  get status() { return this.#work || this.#cancelTimer ? 'syncing' : this.#retryAt ? 'error' : 'ready'; }

  notify() {
    if (this.#stopped) return;
    this.#changed = true;
    const now = this.#now();
    if (!this.#work && now >= this.#retryAt) this.#after(Math.max(membershipChangeDelayMs, this.#nextChangeAt - now));
  }

  ensureFresh(force = false): boolean {
    if (!force && this.status === 'ready' && !this.#changed && this.#completedAt !== null &&
        this.#now() - this.#completedAt < membershipFreshnessMs) return true;
    this.#synchronize();
    return false;
  }

  async refreshAfterCleanup(): Promise<boolean> {
    await this.#work;
    if (!this.#current()) return false;
    if (this.#changed) this.#clearTimer();
    this.#completedAt = null;
    this.#synchronize();
    await this.#work;
    return this.#current() && this.#completedAt !== null;
  }

  stop() {
    this.#stopped = true;
    this.#clearTimer();
    return this.#work ?? this.#predecessor;
  }

  #clearTimer() {
    this.#cancelTimer?.();
    this.#cancelTimer = undefined;
  }

  #after(delayMs: number) {
    if (this.#cancelTimer || this.#stopped) return;
    this.#cancelTimer = this.#schedule(delayMs, () => {
      this.#cancelTimer = undefined;
      if (this.#current()) this.#synchronize();
    });
  }

  #synchronize() {
    if (this.#stopped || this.#work || this.#cancelTimer || this.#now() < this.#retryAt) return;
    if (this.#changed) this.#nextChangeAt = this.#now() + membershipChangeGapMs;
    this.#changed = false;
    this.#work = this.#run();
  }

  async #run() {
    let updated = false;
    try {
      // The previous identity can still be writing under this account name.
      await this.#predecessor;
      this.#predecessor = undefined;
      const result = await this.#scan(this.#current);
      if (result === 'published') {
        this.#completedAt = this.#now();
        this.#retryAt = 0;
        updated = true;
      } else if (result === 'discarded') {
        this.#completedAt = null;
        this.#after(membershipRetryMs);
      }
    } catch (error) {
      this.#retryAt = this.#now() + retryDelay(error);
    } finally {
      this.#work = undefined;
    }
    if (!this.#current()) return;
    // An update during pagination can concern an already scanned page.
    if (this.#changed) this.notify();
    if (updated) this.#onSynchronized?.();
  }
}
