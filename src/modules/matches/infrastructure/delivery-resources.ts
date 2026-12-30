import { availableParallelism, cpus } from 'node:os';
import { performance } from 'node:perf_hooks';
import { captureBatch } from '../../../config/database.js';

type Load = { databaseWaiting: number; writesBusy: boolean };
type Limit = 'warming' | 'cpu' | 'loop' | 'database' | 'writes' | 'ready';
type Sample = ReturnType<typeof counters>;

// Use cumulative times across the CPUs visible to Node. A process-only
// measurement would miss the database and other tasks competing for the host.
function counters() {
  const cores = cpus();
  let busy = 0, idle = 0;
  for (const { times } of cores) {
    busy += times.user + times.nice + times.sys + times.irq;
    idle += times.idle;
  }
  const loop = performance.eventLoopUtilization();
  return { cores: cores.length, busy, idle, active: loop.active, inactive: loop.idle };
}

function percent(busy: number, idle: number) {
  if (busy < 0 || idle < 0 || busy + idle <= 0) return;
  return Math.round(100 * busy / (busy + idle));
}

// Shared by all readers in one runtime. Sample lazily, with no interval to
// outlive the service. The 50–60% band is a feedback target, not a CPU quota.
export class DeliveryResources {
  readonly #load: () => Load;
  readonly #read: () => Sample;
  readonly #now: () => number;
  readonly #maximum: number;
  #previous: Sample;
  #at: number;
  #cpu: number | undefined;
  #loop = 0;
  #width: number;
  #reason: Limit = 'warming';

  constructor(load: () => Load, parallelism = availableParallelism(), read = counters, now = () => performance.now()) {
    this.#load = load;
    this.#read = read;
    this.#now = now;
    this.#maximum = Math.max(1, Math.min(captureBatch.rows, parallelism));
    this.#width = Math.max(1, Math.round(this.#maximum * 0.55));
    this.#previous = read();
    this.#at = now();
  }

  snapshot(remaining = 0) {
    const { databaseWaiting, writesBusy } = this.#load();
    const now = this.#now();
    if (now - this.#at >= 1000) {
      const current = this.#read(), previous = this.#previous;
      this.#previous = current;
      this.#at = now;
      this.#cpu = current.cores && current.cores === previous.cores
        ? percent(current.busy - previous.busy, current.idle - previous.idle) : undefined;
      this.#loop = percent(current.active - previous.active, current.inactive - previous.inactive) ?? 0;
      if (this.#loop >= 80 || (this.#cpu ?? 0) > 60) {
        this.#width = Math.max(1, Math.floor(this.#width / 2));
        this.#reason = this.#loop >= 80 ? 'loop' : 'cpu';
      } else if (this.#cpu !== undefined) {
        if (remaining > this.#width && this.#cpu < 50 && this.#loop < 70) {
          this.#width = Math.min(this.#maximum, this.#width + 1);
        }
        this.#reason = 'ready';
      } else {
        this.#reason = 'warming';
      }
    }
    // Readers can observe contention between CPU samples. Drain through a
    // single local delivery until the next healthy sample, then grow slowly.
    if (writesBusy || databaseWaiting > 0) {
      this.#width = 1;
      this.#reason = writesBusy ? 'writes' : 'database';
    }
    return {
      ...(this.#cpu !== undefined && { cpuPercent: this.#cpu }),
      deliveryWidth: this.#width, eventLoopPercent: this.#loop, databaseWaiting, resourceReason: this.#reason,
    };
  }
}
