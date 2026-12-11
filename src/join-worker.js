import { joinWorkerSchedule } from './config/telegram.js';

export function createJoinWorker({
  targets, pollMs = joinWorkerSchedule.pollMs, batchSize = joinWorkerSchedule.batchSize, dispatchGapMs = 0,
}) {
  let started = false;
  let stopped = false;
  let timer;
  let running;
  let requested = false;
  let nextDispatchAt = 0;
  let scheduledAt = Infinity;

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
      while (!stopped && count < batchSize && await targets.processNext()) {
        count++;
        if (dispatchGapMs) {
          nextDispatchAt = Date.now() + dispatchGapMs;
          break;
        }
      }
    } catch {
      // Request errors may contain Telegram or PostgreSQL connection details.
      console.warn('Не удалось обработать очередь вступления. Сервер повторит проверку.');
      requested = false;
    }
    schedule(requested || count === batchSize ? Math.min(joinWorkerSchedule.busyPollMs, pollMs) : pollMs);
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
