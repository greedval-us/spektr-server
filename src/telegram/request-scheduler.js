import { CapacityWindow } from './capacity-window.ts';
import { LatencyWindow } from '../shared/latency-window.ts';
import { GlobalPace } from './global-pace.ts';
/** @import { RequestSchedule, RpcReporter, ScheduleRequest } from './types.ts' */
import { DialogBackoff } from './dialog-backoff.ts';
import { AccountPaces } from './account-pace.ts';
import { RequestDispatcher } from './request-dispatcher.ts';
import { RequestQueue } from './request-queue.ts';
import { createRequestLimits } from './request-limits.ts';

/** @param {import('../modules/matches/ports/history.ts').UnreadWaitStore | undefined} waits @param {RequestSchedule} schedule */
export function createRequestScheduler(waits, { globalGapMs, accountGapMs, maxQueued = 128, adaptive = false }) {
  if (!waits) throw new Error('Telegram scheduling requires a wait store.');
  const globalPace = new GlobalPace(globalGapMs, adaptive);
  const capacity = new CapacityWindow(globalGapMs);
  const dispatcher = new RequestDispatcher(globalPace);
  const paces = new AccountPaces(accountGapMs);
  /** @type {Map<string, AbortSignal>} */
  const active = new Map();
  const limitsFor = createRequestLimits(waits, id => globalPace.flood(id, performance.now()));

  /** @param {string} userId @param {AbortSignal} closed @param {RpcReporter} [reportRpcError] */
  return function forAccount(userId, closed, reportRpcError) {
    const pace = paces.connect(userId, closed);
    if (!closed.aborted) {
      active.set(userId, closed);
      closed.addEventListener('abort', () => {
        if (active.get(userId) === closed) active.delete(userId);
      }, { once: true });
    }
    const limits = limitsFor(userId, () => pace.restoreWait());
    const dialogs = new DialogBackoff();
    const queue = new RequestQueue(maxQueued);
    const localWait = new LatencyWindow();

    /** @type {ScheduleRequest} */
    const schedule = (send, cancelled, method, check, priority) => {
      const signal = cancelled ? AbortSignal.any([closed, cancelled]) : closed;
      const isDialog = method === 'messages.GetDialogs';
      const queuedAt = performance.now();
      return queue.enqueue(method, signal, async () => {
        signal.throwIfAborted();
        await limits.check(method);

        // Measure account contention separately from competing sessions. Include
        // its own pacing deadline, but only count calls that actually started.
        const readyAt = pace.readyAt;
        const localMs = Math.max(performance.now(), readyAt) - queuedAt;
        return dispatcher.submit({ readyAt, signal, method, priority, check() {
          check?.();
          limits.checkWait();
        } }, async now => {
          localWait.add(localMs);
          capacity.started(now,globalPace.gapMs(now));
          try {
            let pending;
            try { pending = send(signal); }
            finally { pace.started(performance.now()); }
            const result = await pending;
            if (isDialog && !signal.aborted) dialogs.success();
            if (!signal.aborted && method !== 'updates.GetState') pace.success();
            return result;
          } catch (error) {
            const shouldReport = !signal.aborted;
            if (isDialog && shouldReport) dialogs.failure(error);
            const { failure, retryAt } = await limits.applyFailure(method, error);
            if (retryAt) pace.flood();
            if (shouldReport) await reportRpcError?.(method, error, retryAt);
            throw failure;
          }
        });
      }, priority, isDialog ? dialogs.readyAt : undefined);
    };
    return Object.assign(schedule, {
      pacing: () => pace.snapshot(),
      pressure: () => capacity.level(performance.now()),
      admission() {
        const now = performance.now();
        const local = localWait.snapshot();
        return {
          ...(local && { localQueueP90Ms: local.p90Ms }),
          schedulerSparePercent: capacity.sparePercent(now),
          activeAccounts: active.size,
          globalGapMs: globalPace.gapMs(now),
          slowing: globalPace.gapMs(now) > globalGapMs,
        };
      },
    });
  };
}
