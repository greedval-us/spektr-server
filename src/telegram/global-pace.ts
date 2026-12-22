import { globalPacing as policy } from '../config/telegram.js';

// One instance per dispatcher. All timestamps use the same monotonic clock.
// Only actual starts and remote rate-limit responses affect this policy.
export class GlobalPace {
  readonly #floor: number;
  readonly #adaptive: boolean;
  readonly #starts: number[] = [];
  readonly #floods = new Map<string, number>();
  #last = -Infinity;
  #steps = 0;
  #changed = -Infinity;

  constructor(floorMs: number, adaptive = false) {
    this.#floor = floorMs;
    this.#adaptive = adaptive;
  }

  started(now: number) {
    this.#last = now;
    if (!this.#adaptive) return;
    this.#starts.push(now);
    if (this.#starts.length > policy.busyStarts) this.#starts.shift();
    this.#expire(now);
  }

  flood(userId: string, now: number) {
    if (!this.#adaptive) return;
    this.#expire(now);
    this.#floods.delete(userId);
    this.#floods.set(userId, now);
    if (this.#floods.size < 2) return;

    const busy = this.#starts.length === policy.busyStarts && this.#starts[0]! > now - policy.windowMs;
    const steps = this.#floods.size - 1 + Number(busy);
    this.#steps = Math.max(this.#level(now), Math.min(steps, policy.maxSteps));
    this.#changed = now;
  }

  #expire(now: number) {
    for (const [id, at] of this.#floods) {
      if (at > now - policy.windowMs) break;
      this.#floods.delete(id);
    }
  }

  #level(now: number) {
    const quiet = now - this.#changed - policy.windowMs;
    if (quiet < 0) return this.#steps;
    return Math.max(0, this.#steps - 1 - Math.floor(quiet / policy.recoveryStepMs));
  }

  gapMs(now: number) {
    return this.#floor + this.#level(now) * policy.stepMs;
  }

  nextAt(now: number) {
    return this.#last + this.gapMs(now);
  }
}
