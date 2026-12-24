// Bounded minute buckets for one verified connection. Ignore future buckets
// after a clock correction, just as we expire buckets outside the last day.
export class RollingVolume {
  readonly #minutes = new Map<number, number>();

  add(now: number) {
    const minute = Math.floor(now / 60000);
    this.#minutes.set(minute, (this.#minutes.get(minute) ?? 0) + 1);
    if (this.#minutes.size > 1440) this.#minutes.delete(this.#minutes.keys().next().value!);
  }

  totals(now: number) {
    const current = Math.floor(now / 60000);
    let hour = 0, day = 0;
    for (const [minute, count] of this.#minutes) {
      if (minute <= current - 1440 || minute > current) {
        this.#minutes.delete(minute);
        continue;
      }
      day += count;
      if (minute > current - 60) hour += count;
    }
    return { minute: this.#minutes.get(current) ?? 0, hour, day };
  }
}
