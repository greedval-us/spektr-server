import type { SupervisionConfig } from '../../../config/supervision.ts';
import { Recovery } from '../domain/recovery.ts';
import { errorCode } from '../../../errors.js';

type Connect = (name: string) => Promise<unknown>;
type Probe = (name: string) => Promise<'online' | 'offline' | 'login_required'>;

export class SessionSupervisor {
  #config;
  #now;
  #accounts = new Map<string, Recovery>();
  #jobs = new Map<string, Promise<void>>();
  readonly #restoring = new Set<string>();
  readonly #random: () => number;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;

  constructor(config: SupervisionConfig, now = Date.now, random = Math.random) {
    this.#random = random;
    this.#config = config;
    this.#now = now;
  }

  status(name: string) { return this.#accounts.get(name)?.status(); }
  forget(name: string) { this.#accounts.delete(name); }
  revoked = (name: string) => this.#accounts.get(name)?.block('login_required');

  async connect<T>(name: string, open: () => Promise<T>): Promise<T> {
    const state = this.#accounts.get(name) ?? new Recovery(this.#config, this.#random);
    this.#accounts.set(name, state);
    state.begin(this.#now());
    try {
      const result = await open();
      if (state.state === 'connecting') state.online(this.#now());
      return result;
    } catch (error) {
      if (state.state === 'connecting') state.failed(this.#now(), error);
      throw error;
    }
  }

  start(connect: Connect, probe: Probe) {
    if (this.#timer || this.#stopped) return;
    this.#timer = setInterval(() => { void this.tick(connect, probe); }, this.#config.tickMs);
    this.#timer.unref();
  }

  async tick(connect: Connect, probe: Probe) {
    if (this.#stopped) return;
    const jobs = [];
    // Slow reconnects can occupy every slot beyond another account's deadline.
    const now = this.#now();
    const ready = [...this.#accounts].filter(([name, state]) => state.due <= now && !this.#jobs.has(name));
    for (const [name, state] of ready.sort((a, b) => a[1].due - b[1].due)) {
      // Bound each class separately. A slow handshake must not suspend live probes.
      const restoring = state.state === 'recovering';
      const used = restoring ? this.#restoring.size : this.#jobs.size - this.#restoring.size;
      if (used >= this.#config.concurrency) continue;
      if (this.#accounts.get(name) !== state || state.due > now || this.#jobs.has(name)) continue;
      if (restoring) this.#restoring.add(name);
      const job = this.#check(name, state, connect, probe).finally(() => {
        this.#restoring.delete(name);
        this.#jobs.delete(name);
      });
      this.#jobs.set(name, job);
      jobs.push(job);
    }
    await Promise.all(jobs);
  }

  async #check(name: string, state: Recovery, connect: Connect, probe: Probe) {
    const prior = state.state;
    const due = state.due;
    try {
      if (prior === 'recovering') {
        // The regular saved-session command serializes retries with removal and manual login.
        await connect(name);
        if (state.state === prior && state.due === due) state.online(this.#now());
        return;
      }
      const result = await probe(name);
      if (state.state !== prior || state.due !== due) return;
      if (result === 'login_required') state.block(result);
      else if (result === 'offline') state.failed(this.#now());
      else state.online(this.#now());
    } catch (error) {
      if (state.state !== prior || state.due !== due) return;
      if (this.#accounts.get(name) !== state) return;
      if (errorCode(error) === 'NOT_FOUND') this.forget(name);
      else state.failed(this.#now(), error);
    }
  }

  stop() {
    this.#stopped = true;
    clearInterval(this.#timer);
    return Promise.allSettled(this.#jobs.values());
  }
}
