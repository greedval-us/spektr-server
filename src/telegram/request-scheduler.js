import { setTimeout as delay } from 'node:timers/promises';
import { joinRetry } from '../config/telegram.js';
import { accountRestriction, floodWait, GroupOperationError, safeError } from './group-errors.js';

const joinMethods = new Set(['channels.JoinChannel', 'messages.ImportChatInvite']);
const cleanupMethods = new Set(['channels.LeaveChannel', 'messages.DeleteChatUser', 'messages.DeleteHistory']);

function rememberRestriction(restrictions, method, reason) {
  if (restrictions.get(method) !== 'FROZEN_METHOD_INVALID') restrictions.set(method, reason);
}

function deniedReason(restrictions, method) {
  let denied;
  for (const [deniedMethod, reason] of restrictions) {
    if (deniedMethod === method || joinMethods.has(method) ||
        (reason === 'FROZEN_METHOD_INVALID' && cleanupMethods.has(method))) {
      if (reason === 'FROZEN_METHOD_INVALID') return reason;
      denied = reason;
    }
  }
  return denied;
}

function waitError(seconds) {
  return Object.assign(new GroupOperationError('RESOURCE_EXHAUSTED', undefined, seconds), { managedWait: true });
}

export function createRequestScheduler(waits, { globalGapMs, accountGapMs }) {
  let nextGlobal = 0;
  const unpersisted = new Map();

  return function forAccount(userId, closed, reportRpcError) {
    let tail = Promise.resolve();
    let nextAccount = 0;
    let blockedUntil = 0;
    let restored = false;
    const restrictions = new Map();

    async function persistRestrictions() {
      const pending = unpersisted.get(userId);
      if (!pending) return true;
      // Keep every pending denial in force if the database is down during reconnect.
      for (const [method, reason] of pending) rememberRestriction(restrictions, method, reason);
      for (const [method, reason] of pending) {
        try { await waits.restrict?.(userId, method, reason); }
        catch { return false; }
        pending.delete(method);
      }
      unpersisted.delete(userId);
      return true;
    }

    async function applyFailure(method, error) {
      const reason = accountRestriction(error);
      if (reason) {
        // FROZEN_PARTICIPANT_MISSING denies one peer, not all reads using this method.
        const deniedMethod = error.errorMessage === 'FROZEN_PARTICIPANT_MISSING' ? 'account' : method;
        const pending = unpersisted.get(userId) ?? new Map();
        rememberRestriction(pending, deniedMethod, reason);
        unpersisted.set(userId, pending);
        if (!await persistRestrictions()) {
          console.warn('Не удалось сохранить ограничение Telegram. Сервер повторит запись при следующем запросе.');
        }
        return { failure: safeError(error) };
      }
      const flood = floodWait(error);
      if (!flood) return { failure: error };
      const seconds = flood.accountAtCapacity ? 2_147_483_647 :
        Math.max(1, flood.retryAfterSeconds ?? joinRetry.defaultFloodWaitSeconds);
      blockedUntil = Date.now() + seconds * 1000;
      let retryAt = new Date(blockedUntil).toISOString();
      try {
        const stored = await waits.postpone(userId, seconds);
        if (stored) {
          retryAt = stored.retryAt;
          // Use the database's remaining duration to respect an existing longer wait across different clocks.
          blockedUntil = Math.max(blockedUntil, Date.now() + stored.remainingMs);
        }
      } catch {
        console.warn('Не удалось сохранить паузу Telegram. Она действует до перезапуска сервера.');
      }
      return { failure: waitError(seconds), retryAt };
    }

    return function schedule(send, cancelled, method) {
      const signal = cancelled ? AbortSignal.any([closed, cancelled]) : closed;
      const work = tail.then(async () => {
        signal.throwIfAborted();
        await persistRestrictions();
        if (!restored) {
          const remaining = await waits.remaining(userId);
          blockedUntil = Date.now() + remaining;
        }
        if (!restored || joinMethods.has(method) || cleanupMethods.has(method)) {
          // Another session of this identity can observe a restriction while we are online.
          for (const row of await waits.restrictions?.(userId) ?? []) rememberRestriction(restrictions, row.method, row.reason);
          restored = true;
        }
        const denied = deniedReason(restrictions, method);
        if (denied) throw safeError({ errorMessage: denied });
        const remaining = blockedUntil - Date.now();
        if (remaining > 0) throw waitError(Math.ceil(remaining / 1000));

        // Acquire a global slot only when the account is ready. A paused or busy
        // account never holds the other accounts behind its own queue.
        while (true) {
          signal.throwIfAborted();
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
          const { failure, retryAt } = await applyFailure(method, error);
          if (shouldReport) await reportRpcError?.(method, error, retryAt);
          throw failure;
        }
      });
      tail = work.catch(() => {});
      return work;
    };
  };
}
