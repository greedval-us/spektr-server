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
    return target(await joinClaimed(row, account, store, inspected));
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

  return async function checkAndJoin(client, id, accountName, account, options) {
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
  };
}
