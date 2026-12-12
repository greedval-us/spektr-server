// @ts-check
import { logEvent } from '../../../shared/logger.ts';
import { joinWorkerSchedule } from '../../../config/telegram.js';

/**
 * @param {{ targets: Pick<import('./queue-scheduler.ts').QueueScheduler, 'processNext'>,
 *   pollMs?: number, batchSize?: number, dispatchGapMs?: number }} options
 */
export function createJoinWorker({
  targets, pollMs = joinWorkerSchedule.pollMs, batchSize = joinWorkerSchedule.batchSize,
  dispatchGapMs = joinWorkerSchedule.dispatchGapMs,
}) {
  const paced = dispatchGapMs > 0;
  const limit = paced ? 1 : batchSize;
  let started = false;
  let stopped = false;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<void> | undefined} */
  let running;
  let requested = false;
  let nextDispatchAt = 0;
  let scheduledAt = Infinity;

  /** @param {number} delay */
  function schedule(delay) {
    if (stopped) return;
    const now = Date.now();
    const at = Math.max(now + delay, nextDispatchAt);
    if (at >= scheduledAt) return;
    clearTimeout(timer);
    scheduledAt = at;
    timer = setTimeout(() => {
      scheduledAt = Infinity;
      running = drain().finally(() => { running = undefined; });
    }, at - now);
    timer.unref();
  }

  async function drain() {
    requested = false;
    let count = 0;
    try {
      while (!stopped && count < limit && await targets.processNext()) count++;
      if (paced && count) nextDispatchAt = Date.now() + dispatchGapMs;
    } catch {
      // Request errors may contain Telegram or PostgreSQL connection details.
      logEvent('targets.queue.failed');
      requested = false;
    }
    const fullBatch = !paced && count === limit;
    schedule(requested || fullBatch ? Math.min(joinWorkerSchedule.busyPollMs, pollMs) : pollMs);
  }

  function wake() {
    if (!started || stopped) return;
    if (running) requested = true;
    else schedule(0);
  }

  return {
    start() {
      if (started || stopped) return;
      started = true;
      wake();
    },
    wake,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
