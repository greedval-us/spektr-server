import { claim, hasOtherApproval, readTargetPage, requestMembershipRecheck, retryFailedTarget,
  withImportedTarget, withTargetLocks } from '../db/target-store.js';
import { reserveNextTarget } from '../db/join-queue.js';
import { claimedJoinStore, saveJoinResult } from '../db/join-results.js';
import { coverTarget, reopenDepartedTarget, releaseDepartedAlias } from '../db/target-coverage.js';
import { deferAmbiguousJoin, offlineCoverageUnknown } from '../db/coverage-checks.js';
import { inspectTarget, resolveMembership } from './join-inspection.js';
import { parseTargetReference } from '../telegram/target-reference.js';
import { cancelRemovedAlias, requestTargetRemoval } from '../db/target-removals.js';
import { failure, operationCodes, positiveId, requireAccountName, requireChatId, target, targetReference } from './model.js';
import { processTargetRemoval } from './removal-service.js';
import { reconcileSharedChat } from './shared-chat-service.js';
import { joinClaimed } from './claimed-join.js';

export function createTargetService({ pool, monitor, isReadyForAssignment = () => true, listSavedSessions, refreshSessionMemberships,
  joinAttemptIntervalSeconds }) {
  async function sessionNamesFor(online) {
    if (!listSavedSessions) return null;
    return [...new Set([...await listSavedSessions(), ...online.map(session => session.accountName)])];
  }

  async function finishJoin(client, row, account, inspected) {
    const store = claimedJoinStore(client, row, account.userId, joinAttemptIntervalSeconds);
    return target(await joinClaimed(row, account, store, inspected));
  }

  async function listPage(request, scope) {
    const { rows, nextBeforeId } = await readTargetPage(pool, request, scope);
    return { targets: rows.map(target), nextBeforeId };
  }

  async function deferJoin(client, row, chatId, { accountName, sessions, sessionNames, online }) {
    const original = new Map(sessions.map(s => [s.accountName, s.userId]));
    const offline = (sessionNames ?? []).filter(name => !original.has(name));
    if (await offlineCoverageUnknown(client, offline, chatId)) return row;
    const latest = online();
    if (latest.length !== sessions.length || latest.some(s => original.get(s.accountName) !== s.userId) ||
        !isReadyForAssignment(latest)) return row;
    const deferred = await deferAmbiguousJoin(client, row, chatId, accountName, latest);
    if (deferred || !chatId) return deferred;
    // Do not resubmit a request whose original peer reservation was removed.
    if (await hasOtherApproval(client, chatId, row.id)) return row;
    await releaseDepartedAlias(client, chatId, row.id);
    return null;
  }

  async function checkAndJoin(client, id, accountName, account, options) {
    const { readOnly } = options;
    const row = await claim(client, id, accountName, account.userId, { ...options, inspecting: true });
    if (row.status === 'awaiting_approval') {
      if (row.chat_id) refreshSessionMemberships?.({ accountName, userId: account.userId });
      return finishJoin(client, row, account);
    }
    if (await cancelRemovedAlias(client, row, row.chat_id)) return target({ ...row, status: 'removed' });
    if (!['pending', 'assigned', 'joining'].includes(row.status)) return await finishJoin(client, row, account);
    const candidate = { accountName, userId: account.userId };
    const online = () => monitor.connectedSessions?.() ?? [candidate];
    const sessions = online();
    if (!isReadyForAssignment(sessions)) return target(row);
    const sessionNames = await sessionNamesFor(sessions);
    const cached = await coverTarget(client, row, { sessionNames });
    if (cached) return target(await cancelRemovedAlias(client, cached, cached.chat_id) ? { ...cached, status: 'removed' } : cached);
    const reference = targetReference(row);
    const current = await inspectTarget(client, row, account, reference, { accountName, readOnly, lockInspection: options.lockInspection });
    if (row.status === 'joining' && current.status === 'joined') return target(await saveJoinResult(client, id, 'joined', current.chatId));
    const { chatId, owner } = await resolveMembership(client, row, current, reference, { candidate, sessions, monitor, options });
    if (await cancelRemovedAlias(client, row, chatId)) return target({ ...row, status: 'removed' });
    const covered = await coverTarget(client, row, { chatId, owner, sessionNames });
    if (covered) return target(covered);
    if (owner || readOnly) return target(row);
    const deferred = await deferJoin(client, row, chatId, { accountName, sessions, sessionNames, online });
    if (deferred) return target(deferred);
    const claimed = await claim(client, id, accountName, account.userId, options);
    return await finishJoin(client, claimed, account, { ...current, chatId });
  }

  const service = {
    async remove({ id = '', accountName = '', chatId = '', expectedAccountName, expectedChatId } = {}) {
      if (id) {
        if (accountName || chatId) throw failure('INVALID_ARGUMENT');
        if (expectedAccountName !== undefined && expectedAccountName !== '') requireAccountName(expectedAccountName);
        if (expectedChatId !== undefined && expectedChatId !== '') requireChatId(expectedChatId);
        return requestTargetRemoval(pool, { id: positiveId(id), expectedAccountName, expectedChatId });
      }
      if (expectedAccountName !== undefined || expectedChatId !== undefined) throw failure('INVALID_ARGUMENT');
      requireAccountName(accountName);
      requireChatId(chatId);
      return requestTargetRemoval(pool, { accountName, chatId });
    },
    async add({ reference, refreshMemberships = false }) {
      return withImportedTarget(pool, parseTargetReference(reference), async (client, row) => {
        const online = monitor?.connectedSessions?.() ?? [];
        const ready = isReadyForAssignment(online, refreshMemberships);
        if (['joined', 'already_member', 'left'].includes(row.status)) {
          if (row.status !== 'left' && !ready && online.some(session => session.accountName === row.account)) {
            await requestMembershipRecheck(client, row.id);
            return target(row);
          }
          row = await reopenDepartedTarget(client, row);
        }
        if (ready && row.status === 'pending') {
          const sessionNames = await sessionNamesFor(online);
          const covered = await coverTarget(client, row, { sessionNames });
          if (covered && await cancelRemovedAlias(client, covered, covered.chat_id)) throw failure('FAILED_PRECONDITION');
          return target(covered ?? row);
        }
        return target(row);
      });
    },

    async retry({ id } = {}) {
      return target(await retryFailedTarget(pool, positiveId(id)));
    },

    list(request = {}) {
      return listPage(request);
    },

    async listSession({ accountName, category, beforeId, limit } = {}) {
      requireAccountName(accountName);
      if (category !== 'joined' && category !== 'waiting') throw failure('INVALID_ARGUMENT');
      return listPage({ beforeId, limit }, { accountName, category });
    },

    async join({ id, accountName, previousAccount, readOnly = false }) {
      positiveId(id);
      requireAccountName(accountName);
      return withTargetLocks(pool, accountName, id, async (client, locks) => {
        const account = monitor.targetAccount(accountName, client.signal);
        return await checkAndJoin(client, id, accountName, account, { previousAccount, readOnly, ...locks });
      });
    },
    async processNext() {
      const online = monitor.connectedSessions();
      // Keep even a single idle account up to date if Telegram missed a push.
      for (const session of online) refreshSessionMemberships?.(session);
      if (await processTargetRemoval(pool, monitor)) return true;
      if (online.length > 1 && await reconcileSharedChat(pool, monitor, online)) return true;
      const work = await reserveNextTarget(pool, () => monitor.connectedSessions(), isReadyForAssignment);
      if (!work) return false;
      try {
        await service.join(work);
      } catch (error) {
        // Classified Telegram failures have already updated the durable schedule.
        // Disconnection, contention or a new pause before claim keep the reservation.
        if (!operationCodes.has(error.code)) throw error;
      }
      return true;
    },
  };
  return service;
}
