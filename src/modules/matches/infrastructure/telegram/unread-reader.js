// @ts-check
import { logEvent } from '../../../../shared/logger.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { telegramConfig, unreadSchedule } from '../../../../config/telegram.js';
import { safeError } from '../../../../telegram/group-errors.js';

// One reader per verified Telegram identity. Push events can bring a sweep forward
// but can neither start overlapping scans nor shorten a Telegram wait.
/** @param {import('./types.ts').ReaderOptions} options */
export function startUnreadReader({ userId, waits, scan, isActive, processMessage, schedule = unreadSchedule }) {
  const controller = new AbortController();
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<void> | undefined} */
  let running;
  let earliest = 0;
  let scheduledAt = Infinity;
  let wakeRequested = false;
  const active = () => !controller.signal.aborted && isActive();

  /** @param {number} at */
  function arm(at) {
    if (controller.signal.aborted || at >= scheduledAt) return;
    clearTimeout(timer);
    scheduledAt = at;
    timer = setTimeout(() => {
      scheduledAt = Infinity;
      if (Date.now() < at) {
        arm(at);
        return;
      }
      running = run().finally(() => {
        running = undefined;
        // Successful scans already include the minimum gap. Errors have their own retry deadline.
        arm(wakeRequested ? earliest : Math.max(earliest, Date.now() + schedule.sweepMs));
        wakeRequested = false;
      });
    }, Math.min(2_147_483_647, Math.max(0, at - Date.now())));
    timer.unref();
  }

  async function run() {
    if (!active() || Date.now() < earliest) return;
    try {
      const remaining = await waits.remaining(userId);
      if (remaining > 0) {
        earliest = Date.now() + remaining;
        wakeRequested = true;
        return;
      }
      if (!active()) return;
      await scan({ processMessage, isActive: active,
        pause: () => schedule.requestGapMs ? delay(schedule.requestGapMs, undefined, { signal: controller.signal }) : undefined });
      earliest = Date.now() + schedule.minimumSweepGapMs;
    } catch (error) {
      const failure = error && typeof error === 'object' && 'code' in error && error.code === 'RESOURCE_EXHAUSTED'
        ? error : safeError(error);
      if (failure.code === 'RESOURCE_EXHAUSTED') {
        const seconds = 'retryAfterSeconds' in failure && typeof failure.retryAfterSeconds === 'number'
          ? failure.retryAfterSeconds : telegramConfig.defaultFloodWaitSeconds;
        earliest = Date.now() + Math.max(1, seconds) * 1000;
        if (!('managedWait' in failure && failure.managedWait)) {
          try { await waits.postpone(userId, seconds); }
          catch { logEvent('telegram.unread.wait.failed'); }
        }
      } else if (!controller.signal.aborted) {
        earliest = Date.now() + schedule.retryMs;
        logEvent('telegram.unread.scan.failed');
      }
      wakeRequested = true;
    }
  }

  arm(Date.now());
  return {
    wake() {
      if (running) wakeRequested = true;
      else arm(Math.max(Date.now(), earliest));
    },
    async stop() {
      controller.abort();
      clearTimeout(timer);
      await running;
    },
  };
}
