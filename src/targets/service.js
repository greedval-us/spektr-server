import { targetStatus, isCovered } from '../contracts/targets.js';
import { readTargetPage, requestMembershipRecheck, retryFailedTarget, withImportedTarget, withTargetLocks } from '../db/target-store.js';
import { reserveNextTarget } from '../db/join-queue.js';
import { coverTarget, reopenDepartedTarget } from '../db/target-coverage.js';
import { cancelRemovedAlias, requestTargetRemoval } from '../db/target-removals.js';
import { parseTargetReference } from '../telegram/target-reference.js';
import { failure, positiveId, requireAccountName, requireChatId, target } from './model.js';
import { createJoinCoordinator } from './join-coordinator.js';
import { processTargetRemoval } from './removal-service.js';
import { reconcileSharedChat } from './shared-chat-service.js';
import { createTargetQueue } from './target-queue.js';
import { insertPendingBatch } from '../db/target-batch.js';
import { TargetBatchImporter } from './batch-importer.js';

export function createTargetService({ pool, monitor, isReadyForAssignment = () => true, listSavedSessions, refreshSessionMemberships,
  joinAttemptIntervalSeconds, onMembershipsChanged }) {
  async function sessionNamesFor(online) {
    if (!listSavedSessions) return null;
    return [...new Set([...await listSavedSessions(), ...online.map(session => session.accountName)])];
  }

  async function listPage(request, scope) {
    const { rows, nextBeforeId } = await readTargetPage(pool, request, scope);
    return { targets: rows.map(target), nextBeforeId };
  }

  const connectedSessions = () => monitor.connectedSessions();
  const checkAndJoin = createJoinCoordinator({
    monitor, sessionNamesFor, isReadyForAssignment, refreshSessionMemberships, joinAttemptIntervalSeconds,
  });
  const service = {
    async remove({ id = '', accountName = '', chatId = '', expectedAccountName, expectedChatId, expectedUserId } = {}) {
      if (id) {
        if (accountName || chatId || expectedUserId !== undefined) throw failure('INVALID_ARGUMENT');
        if (expectedAccountName !== undefined && expectedAccountName !== '') requireAccountName(expectedAccountName);
        if (expectedChatId !== undefined && expectedChatId !== '') requireChatId(expectedChatId);
        return requestTargetRemoval(pool, { id: positiveId(id), expectedAccountName, expectedChatId });
      }
      if (expectedAccountName !== undefined || expectedChatId !== undefined) throw failure('INVALID_ARGUMENT');
      requireAccountName(accountName);
      requireChatId(chatId);
      return requestTargetRemoval(pool, { accountName, chatId, expectedUserId: positiveId(expectedUserId) });
    },

    async add({ reference, refreshMemberships = false }) {
      return withImportedTarget(pool, parseTargetReference(reference), async (client, row) => {
        const online = monitor?.connectedSessions?.() ?? [];
        const ready = isReadyForAssignment(online, refreshMemberships);
        if (isCovered(row.status) || row.status === targetStatus.left) {
          if (row.status !== targetStatus.left && !ready && online.some(session => session.accountName === row.account)) {
            await requestMembershipRecheck(client, row.id);
            return target(row);
          }
          row = await reopenDepartedTarget(client, row);
        }
        if (ready && row.status === targetStatus.pending) {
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

    processNext: createTargetQueue({
      connectedSessions, refreshSessionMemberships, onMembershipsChanged,
      processRemoval: () => processTargetRemoval(pool, monitor),
      reconcileShared: online => reconcileSharedChat(pool, monitor, online),
      reserve: () => reserveNextTarget(pool, connectedSessions, isReadyForAssignment),
      join: work => service.join(work),
    }),
  };
  const batch = new TargetBatchImporter({
    add: service.add,
    insertPending: (entries, cancelled) => insertPendingBatch(pool, entries, cancelled),
    refresh: force => isReadyForAssignment(monitor?.connectedSessions?.() ?? [], force),
  });
  return { ...service, addBatch: batch.run };
}
