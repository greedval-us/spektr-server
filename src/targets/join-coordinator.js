import { targetStatus, canAttemptJoin } from '../contracts/targets.js';
import { claim, hasOtherApproval } from '../db/target-store.js';
import { claimedJoinStore, saveJoinResult } from '../db/join-results.js';
import { coverTarget, releaseDepartedAlias } from '../db/target-coverage.js';
import { deferAmbiguousJoin, offlineCoverageUnknown } from '../db/coverage-checks.js';
import { cancelRemovedAlias } from '../db/target-removals.js';
import { inspectTarget, resolveMembership } from './join-inspection.js';
import { joinClaimed } from './claimed-join.js';
import { target, targetReference } from './model.js';

export function createJoinCoordinator({ monitor, sessionNamesFor, isReadyForAssignment, refreshSessionMemberships,
  joinAttemptIntervalSeconds }) {
  async function finishJoin(client, row, account, inspected) {
    const store = claimedJoinStore(client, row, account.userId, joinAttemptIntervalSeconds);
    return joinClaimed(row, account, store, inspected);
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

  // Inspection can finish the operation from an existing membership, or yield
  // a verified peer for the final claim. No remote join happens in this stage.
  async function prepareJoin(client, row, account, candidate, options) {
    const { accountName } = candidate;
    const online = () => monitor.connectedSessions?.() ?? [candidate];
    const sessions = online();
    if (!isReadyForAssignment(sessions)) return { result: row };
    const sessionNames = await sessionNamesFor(sessions);
    const cached = await coverTarget(client, row, { sessionNames });
    if (cached) {
      const removed = await cancelRemovedAlias(client, cached, cached.chat_id);
      return { result: removed ? { ...cached, status: targetStatus.removed } : cached };
    }
    const reference = targetReference(row);
    const current = await inspectTarget(client, row, account, reference, {
      accountName, readOnly: options.readOnly, lockInspection: options.lockInspection,
    });
    if (row.status === targetStatus.joining && current.status === targetStatus.joined) {
      return { result: await saveJoinResult(client, row.id, targetStatus.joined, current.chatId) };
    }
    const { chatId, owner } = await resolveMembership(client, row, current, reference, { candidate, sessions, monitor, options });
    if (await cancelRemovedAlias(client, row, chatId)) return { result: { ...row, status: targetStatus.removed } };
    const covered = await coverTarget(client, row, { chatId, owner, sessionNames });
    if (covered || owner || options.readOnly) return { result: covered ?? row };
    const deferred = await deferJoin(client, row, chatId, { accountName, sessions, sessionNames, online });
    return deferred ? { result: deferred } : { inspected: { ...current, chatId } };
  }

  return async function checkAndJoin(client, id, accountName, account, options) {
    const candidate = { accountName, userId: account.userId };
    const row = await claim(client, id, accountName, account.userId, { ...options, inspecting: true });
    if (row.status === targetStatus.awaitingApproval) {
      if (row.chat_id) refreshSessionMemberships?.(candidate);
      return target(await finishJoin(client, row, account));
    }
    if (await cancelRemovedAlias(client, row, row.chat_id)) return target({ ...row, status: targetStatus.removed });
    if (!canAttemptJoin(row.status)) return target(await finishJoin(client, row, account));
    const { result, inspected } = await prepareJoin(client, row, account, candidate, options);
    if (result) return target(result);
    const claimed = await claim(client, id, accountName, account.userId, options);
    return target(await finishJoin(client, claimed, account, inspected));
  };
}
