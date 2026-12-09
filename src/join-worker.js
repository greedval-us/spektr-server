export function createJoinWorker({ targets, pollMs = 5000, batchSize = 4 }) {
  let started = false;
  let stopped = false;
  let timer;
  let running;
  let requested = false;

  function schedule(delay) {
    clearTimeout(timer);
    if (stopped) return;
    timer = setTimeout(() => {
      running = drain().finally(() => { running = undefined; });
    }, delay);
    timer.unref();
  }

  async function drain() {
    requested = false;
    let count = 0;
    try {
      while (!stopped && count < batchSize && await targets.processNext()) count++;
    } catch {
      // Request errors may contain Telegram or PostgreSQL connection details.
      console.warn('Не удалось обработать очередь вступления. Сервер повторит проверку.');
      requested = false;
    }
    schedule(requested || count === batchSize ? Math.min(1000, pollMs) : pollMs);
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
