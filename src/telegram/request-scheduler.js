import { setTimeout as delay } from 'node:timers/promises';
import { createRequestLimits } from './request-limits.js';

export function createRequestScheduler(waits, { globalGapMs, accountGapMs }) {
  let nextGlobal = 0;
  const limitsFor = createRequestLimits(waits);

  return function forAccount(userId, closed, reportRpcError) {
    const limits = limitsFor(userId);
    let tail = Promise.resolve();
    let nextAccount = 0;

    return function schedule(send, cancelled, method, checkDispatch) {
      const signal = cancelled ? AbortSignal.any([closed, cancelled]) : closed;
      const work = tail.then(async () => {
        signal.throwIfAborted();
        await limits.check(method);

        // Acquire a global slot only when the account is ready. A paused or busy
        // account never holds the other accounts behind its own queue.
        while (true) {
          signal.throwIfAborted();
          // A local pause consumes no slot and isn't an RPC failure.
          checkDispatch?.();
          const now = performance.now();
          const wait = Math.max(nextAccount, nextGlobal) - now;
          if (wait <= 0) {
            nextGlobal = now + globalGapMs;
            nextAccount = now + accountGapMs;
            break;
          }
          await delay(wait, undefined, { signal });
        }

        try {
          return await send(signal);
        } catch (error) {
          const shouldReport = !signal.aborted;
          const { failure, retryAt } = await limits.applyFailure(method, error);
          if (shouldReport) await reportRpcError?.(method, error, retryAt);
          throw failure;
        }
      });
      tail = work.catch(() => {});
      return work;
    };
  };
}
