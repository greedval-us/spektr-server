import { logEvent } from '../shared/logger.ts';
import type { Restriction, UnreadWaitStore } from '../modules/matches/ports/history.ts';
import { effectiveFloodWaitSeconds } from './flood-wait.js';
import { floodWait, safeError } from './group-errors.js';
import { deniedReason, rememberRestriction, restrictionFor, shouldRefreshRestrictions, type Restrictions } from './method-policy.ts';
import { AccountWaits, waitError } from './account-waits.ts';

export function createRequestLimits(waits: UnreadWaitStore, onFlood: (id: string) => void) {
  // Pending writes follow the Telegram identity across connections to this monitor.
  const unpersisted = new Map<string, Restrictions>();
  const deadlines = new AccountWaits(waits);

  return function forAccount(userId: string, onRestoredWait: () => void) {
    let waitLoaded = false;
    let restrictionsLoaded = false;
    const restrictions: Restrictions = new Map();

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
      if (deadlines.remaining(userId)) {
        await deadlines.persist(userId);
        if (!waitLoaded) onRestoredWait();
        deadlines.check(userId);
      }
      await persistRestrictions();
      if (!waitLoaded) {
        const remaining = await waits.remaining(userId);
        waitLoaded = true;
        if (remaining > 0) {
          deadlines.extend(userId, remaining);
          onRestoredWait();
          deadlines.check(userId);
        }
      }
      if (!restrictionsLoaded || shouldRefreshRestrictions(method)) {
        // Another session of this identity can observe a restriction while we are online.
        for (const row of await waits.restrictions?.(userId) ?? []) rememberRestriction(restrictions, row.method, row.reason);
        restrictionsLoaded = true;
      }
      const denied = deniedReason(restrictions, method);
      if (denied) throw safeError({ errorMessage: denied });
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
      onFlood(userId);
      const seconds = effectiveFloodWaitSeconds(flood);
      const retryAt = await deadlines.block(userId, seconds);
      return { failure: waitError(seconds), retryAt };
    }

    return { check, applyFailure, checkWait: () => deadlines.check(userId) };
  };
}
