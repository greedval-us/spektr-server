// Estimate net catch-up, including new arrivals. Ignore sub-second page
// bursts and stop projecting when progress stops or a new gap begins.
export class DiscussionTrend {
  #baseline: { at: number; lag: number } | undefined;
  #rate = 0;

  observe(at: number, lag: number) {
    if (lag <= 0) {
      this.#baseline = undefined;
      this.#rate = 0;
      return;
    }
    if (!this.#baseline) this.#baseline = { at, lag };
    const elapsed = (at - this.#baseline.at) / 1000;
    if (elapsed < 10) return;
    this.#rate = (this.#baseline.lag - lag) / elapsed;
    this.#baseline = { at, lag };
  }

  estimate(lag: number | undefined, stalled: boolean) {
    if (stalled || !lag || this.#rate <= 0) return {};
    return { recoveryRate: this.#rate, etaSeconds: Math.min(4294967295, Math.ceil(lag / this.#rate)) };
  }
}
