import { effectiveFloodWaitSeconds } from './flood-wait.js';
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

export function createRequestLimits(waits) {
  // Pending writes follow the Telegram identity across connections to this monitor.
  const unpersisted = new Map();
  const pendingWaits = new Map();

  return function forAccount(userId) {
    let blockedUntil = 0;
    let restored = false;
    const restrictions = new Map();

    async function persistWait() {
      const until = pendingWaits.get(userId);
      if (!until) return;
      blockedUntil = Math.max(blockedUntil, until);
      const seconds = Math.ceil((until - Date.now()) / 1000);
      try {
        const stored = seconds > 0 ? await waits.postpone(userId, seconds) : undefined;
        if (stored) blockedUntil = Math.max(blockedUntil, Date.now() + stored.remainingMs);
        if (pendingWaits.get(userId) === until) pendingWaits.delete(userId);
        return stored?.retryAt;
      } catch {
        console.warn('Не удалось сохранить паузу Telegram. Повторим запись при следующем запросе.');
      }
    }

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

    async function check(method) {
      if (pendingWaits.has(userId)) await persistWait();
      await persistRestrictions();
      if (!restored) {
        const remaining = await waits.remaining(userId);
        blockedUntil = Math.max(blockedUntil, Date.now() + remaining);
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
      const seconds = effectiveFloodWaitSeconds(flood);
      const until = Math.max(pendingWaits.get(userId) ?? 0, Date.now() + seconds * 1000);
      pendingWaits.set(userId, until);
      const retryAt = await persistWait() ?? new Date(blockedUntil).toISOString();
      return { failure: waitError(seconds), retryAt };
    }

    return { check, applyFailure };
  };
}
