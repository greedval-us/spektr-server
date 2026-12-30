const levels = ['normal','elevated','high','critical'] as const;
export type PressureLevel = typeof levels[number];

// Measure occupied milliseconds in a rolling minute, including adaptive pacing.
// The separate entry/exit thresholds prevent repeatedly opening and closing admission.
export class CapacityWindow {
  readonly #starts: { at: number; cost: number }[] = [];
  readonly #floor: number;
  #occupied = 0;
  #index = 0;

  constructor(floor: number) { this.#floor = floor; }

  started(now: number, cost = this.#floor) {
    if (cost <= 0) return;
    this.#starts.push({ at: now, cost });
    this.#occupied += cost;
    this.level(now);
  }

  sparePercent(now: number) {
    this.level(now);
    return Math.max(0, Math.floor((60000 - this.#occupied) / 600));
  }

  level(now: number) {
    while (this.#starts.length && this.#starts[0]!.at <= now - 60000) {
      this.#occupied -= this.#starts.shift()!.cost;
    }
    const pct = this.#occupied / 600;
    const thresholds = [65,80,90];
    while (this.#index < thresholds.length && pct >= thresholds[this.#index]!) this.#index++;
    while (this.#index && pct < thresholds[this.#index-1]! - 5) this.#index--;
    return levels[this.#index]!;
  }
}
