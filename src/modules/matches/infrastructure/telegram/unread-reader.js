// @ts-check
import { SweepTrace } from './sweep-reads.ts';
import { SweepRetry } from '../../domain/sweep-retry.ts';
import { logEvent } from '../../../../shared/logger.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { telegramConfig, unreadSchedule } from '../../../../config/telegram.js';
import { safeError } from '../../../../telegram/group-errors.js';

// Node clamps larger timeouts to 1 ms. Long Telegram waits must re-arm instead.
const maxTimerDelayMs = 0x7fffffff;

// One reader per verified Telegram identity. Push events can bring a sweep forward
// but can neither start overlapping scans nor shorten a Telegram wait.
/** @param {import('./types.ts').ReaderOptions} options */
export function startUnreadReader({ accountName = '', userId, waits, scan, health, pressure, isActive, processMessage, schedule = unreadSchedule }) {
  const controller = new AbortController();
  const retry = new SweepRetry(schedule);
  const retryPause = () => delay(retry.readDelay(), undefined, { signal: controller.signal });
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<void> | undefined} */
  let running;
  let earliest = 0;
  let scheduledAt = Infinity;
  let deadlineAt = Infinity;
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
      // Publish the in-flight promise before callbacks (including waits.remaining)
      // can wake or stop this reader synchronously.
      running = Promise.resolve().then(run).finally(() => {
        running = undefined;
        // Successful scans already include the minimum gap. Errors have their own retry deadline.
        // A temporary disconnect can cancel a scan without throwing. Recheck
        // locally, but never shorten an existing Telegram wait or retry deadline.
        const interval = active() ? schedule.sweepMs : schedule.retryMs;
        arm(wakeRequested ? earliest : Math.max(earliest, Math.min(deadlineAt, Date.now() + interval)));
        wakeRequested = false;
      });
    }, Math.min(maxTimerDelayMs, Math.max(0, at - Date.now())));
    timer.unref();
  }

  async function pause() {
    if (schedule.requestGapMs) await delay(schedule.requestGapMs, undefined, { signal: controller.signal });
    if (pressure?.paused) {
      await pressure.wait(controller.signal);
      if (active()) health?.progress();
    }
  }

  async function run() {
    deadlineAt = Infinity;
    if (!active() || Date.now() < earliest) return;
    const trace = new SweepTrace();
    try {
      if (pressure?.paused) {
        await pressure.wait(controller.signal);
        if (!active()) return;
      }
      const remaining = await waits.remaining(userId);
      if (remaining > 0) {
        health?.wait(remaining);
        earliest = Date.now() + remaining;
        wakeRequested = true;
        return;
      }
      if (!active()) return;
      health?.begin();
      await scan({ processMessage, isActive: active, pause, trace, retryPause, signal: controller.signal });
      if (active()) {
        retry.reset();
        health?.finish();
        if (health?.hasBacklog) wakeRequested = true;
        const fresh = health?.discussions?.nextCheckMs();
        const planned = scan.nextDelay?.() ?? Infinity;
        const deadline = Math.max(15000, Math.min(fresh ?? Infinity, planned));
        const gap = Math.min(schedule.minimumSweepGapMs, deadline);
        earliest = Date.now() + gap;
        deadlineAt = Date.now() + deadline;
      } else {
        health?.fail();
        earliest = Date.now() + schedule.retryMs;
        wakeRequested = true;
      }
    } catch (error) {
      health?.fail();
      const failure = error && typeof error === 'object' && 'code' in error && error.code === 'RESOURCE_EXHAUSTED'
        ? error : safeError(error);
      if (failure.code === 'RESOURCE_EXHAUSTED') {
        const seconds = 'retryAfterSeconds' in failure && typeof failure.retryAfterSeconds === 'number'
          ? failure.retryAfterSeconds : telegramConfig.defaultFloodWaitSeconds;
        const delayMs = Math.max(1, seconds) * 1000;
        health?.wait(delayMs);
        earliest = Date.now() + delayMs;
        if (!('managedWait' in failure && failure.managedWait)) {
          try { await waits.postpone(userId, seconds); }
          catch { logEvent('telegram.unread.wait.failed'); }
        }
      } else if (!controller.signal.aborted) {
        earliest = Date.now() + retry.nextDelay();
        trace.failed(error);
        logEvent('telegram.unread.scan.failed', trace.report(accountName, earliest));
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
