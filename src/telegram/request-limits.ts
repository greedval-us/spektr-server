import { logEvent } from '../shared/logger.ts';
import type { Restriction, UnreadWaitStore } from '../modules/matches/ports/history.ts';
import { effectiveFloodWaitSeconds } from './flood-wait.js';
import { floodWait, GroupOperationError, safeError } from './group-errors.js';
import { deniedReason, rememberRestriction, restrictionFor, shouldRefreshRestrictions, type Restrictions } from './method-policy.ts';

function waitError(seconds: number) {
  return Object.assign(new GroupOperationError('RESOURCE_EXHAUSTED', undefined, seconds), { managedWait: true });
}

export function createRequestLimits(waits: UnreadWaitStore) {
  // Pending writes follow the Telegram identity across connections to this monitor.
  const unpersisted = new Map<string, Restrictions>();
  const pendingWaits = new Map<string, number>();

  return function forAccount(userId: string, onRestoredWait: () => void) {
    let blockedUntil = 0;
    let restored = false;
    const restrictions: Restrictions = new Map();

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
        logEvent('telegram.wait.failed');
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

    async function check(method: string) {
      if (pendingWaits.has(userId)) await persistWait();
      await persistRestrictions();
      if (!restored) {
        const remaining = await waits.remaining(userId);
        if (remaining > 0) blockedUntil = Math.max(blockedUntil, Date.now() + remaining);
        if (blockedUntil > Date.now()) onRestoredWait();
      }
      if (!restored || shouldRefreshRestrictions(method)) {
        // Another session of this identity can observe a restriction while we are online.
        for (const row of await waits.restrictions?.(userId) ?? []) rememberRestriction(restrictions, row.method, row.reason);
        restored = true;
      }
      const denied = deniedReason(restrictions, method);
      if (denied) throw safeError({ errorMessage: denied });
      const remaining = blockedUntil - Date.now();
      if (remaining > 0) throw waitError(Math.ceil(remaining / 1000));
      blockedUntil = 0;
    }

    async function applyFailure(method: string, error: unknown): Promise<{ failure: unknown; retryAt?: string }> {
      const restriction = restrictionFor(method, error);
      if (restriction) {
        const pending = unpersisted.get(userId) ?? new Map<string, Restriction['reason']>();
        rememberRestriction(pending, restriction.method, restriction.reason);
        unpersisted.set(userId, pending);
        if (!await persistRestrictions()) {
          logEvent('telegram.limit.failed');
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
