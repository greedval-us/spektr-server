import { membershipTiming } from '../domain/membership-timing.ts';
import type { Schedule } from '../ports/memberships.ts';
import { createMembershipScan, type ScanDependencies } from './membership-scan.ts';

type SyncOptions = ScanDependencies & {
  now: () => number;
  isOnline: () => boolean;
  schedule: Schedule;
  predecessor?: Promise<void> | undefined;
  onSynchronized?(): void;
};

type SyncState =
  | { phase: 'idle'; completedAt?: number }
  | { phase: 'scheduled'; cancel(): void; requested: boolean }
  | { phase: 'running'; work: Promise<boolean>; requested: boolean }
  | { phase: 'error'; retryAt: number }
  | { phase: 'stopped'; drained: Promise<void> | undefined };

export class MembershipSync {
  readonly userId: string;
  readonly #scan: ReturnType<typeof createMembershipScan>;
  readonly #schedule: Schedule;
  readonly #now: SyncOptions['now'];
  readonly #current: SyncOptions['isOnline'];
  readonly #onSynchronized: SyncOptions['onSynchronized'];
  #predecessor: Promise<void> | undefined;
  #state: SyncState = { phase: 'idle' };
  #changed = false;
  #dialogFailures = 0;

  get needsPeerCheck() {
    return this.#dialogFailures >= 2 && (this.#state.phase === 'error' || this.#state.phase === 'running');
  }
  #nextChangeAt = 0;

  constructor(options: SyncOptions) {
    this.userId = options.userId;
    this.#scan = createMembershipScan(options);
    this.#schedule = options.schedule;
    this.#now = options.now;
    this.#current = () => this.#state.phase !== 'stopped' && options.isOnline();
    this.#onSynchronized = options.onSynchronized;
    this.#predecessor = options.predecessor;
  }

  get status() {
    const { phase } = this.#state;
    if (phase === 'running' || phase === 'scheduled') return 'syncing';
    return phase === 'error' ? 'error' : 'ready';
  }

  #available(now: number) {
    const state = this.#state;
    return state.phase === 'idle' || (state.phase === 'error' && now >= state.retryAt);
  }

  notify() {
    if (this.#state.phase === 'stopped') return;
    this.#changed = true;
    const now = this.#now();
    if (this.#available(now)) this.#after(membershipTiming.changeDelay(now, this.#nextChangeAt));
  }

  ensureFresh(force = false): boolean {
    const state = this.#state;
    if (!force && state.phase === 'idle' && !this.#changed && state.completedAt !== undefined &&
        membershipTiming.isFresh(this.#now(), state.completedAt)) return true;
    void this.#synchronize();
    return false;
  }

  requestRefresh() {
    const state = this.#state;
    if (state.phase === 'running' || state.phase === 'scheduled') state.requested = true;
    else void this.#synchronize(true);
  }

  async refreshAfterCleanup(): Promise<boolean> {
    if (this.#state.phase === 'running') await this.#state.work;
    if (!this.#current()) return false;
    if (this.#changed && this.#state.phase === 'scheduled') {
      this.#state.cancel();
      this.#state = { phase: 'idle' };
    }
    return await this.#synchronize() && this.#current();
  }

  stop() {
    const state = this.#state;
    if (state.phase === 'stopped') return state.drained;
    const drained = state.phase === 'running' ? state.work.then(() => {}) : this.#predecessor;
    this.#state = { phase: 'stopped', drained };
    if (state.phase === 'scheduled') state.cancel();
    return drained;
  }

  #after(delayMs: number) {
    const cancel = this.#schedule(delayMs, () => {
      if (this.#state.phase !== 'scheduled' || this.#state.cancel !== cancel) return;
      const { requested } = this.#state;
      this.#state = { phase: 'idle' };
      if (this.#current()) void this.#synchronize(requested);
    });
    this.#state = { phase: 'scheduled', cancel, requested: false };
  }

  #synchronize(requested = false) {
    const now = this.#now();
    if (!this.#available(now)) return false;
    if (this.#changed) this.#nextChangeAt = membershipTiming.nextChange(now);
    this.#changed = false;
    const work = this.#run();
    this.#state = { phase: 'running', work, requested };
    return work;
  }

  async #run() {
    let dialogFailure = false;
    try {
      // The previous identity can still be writing under this account name.
      await this.#predecessor;
      this.#predecessor = undefined;
      const result = await this.#scan(this.#current, () => this.#state.phase === 'running' && this.#state.requested);
      if (this.#state.phase === 'stopped') return false;
      if (typeof result === 'object') {
        dialogFailure = true;
        throw result.dialogError;
      }
      this.#dialogFailures = 0;
      if (result === 'discarded') {
        this.#after(membershipTiming.retryDelay());
        return false;
      }
      this.#state = result === 'published' ? { phase: 'idle', completedAt: this.#now() } : { phase: 'idle' };
      if (result !== 'published' || !this.#current()) return false;
    } catch (error) {
      if (this.#state.phase !== 'stopped') {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        this.#dialogFailures = dialogFailure && (code === 'UNAVAILABLE' || code === 'DEADLINE_EXCEEDED')
          ? this.#dialogFailures + 1 : 0;
        this.#state = { phase: 'error', retryAt: this.#now() + membershipTiming.retryDelay(error, this.#dialogFailures) };
      }
      return false;
    }
    // An update during pagination can concern an already scanned page.
    if (this.#changed) this.notify();
    this.#onSynchronized?.();
    return true;
  }
}
