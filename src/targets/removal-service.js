import { targetStatus } from '../contracts/targets.js';
import { withNextRemoval } from '../db/target-removals.js';
import { removalFailure, removalOutcome } from './removal-policy.js';

async function leave(job, store, account) {
  if (account.userId !== job.telegram_user_id) return removalOutcome('identity_conflict');
  let chatId = job.chat_id;
  if (!chatId) {
    // A public name may have been reassigned since the original request.
    if (job.target_kind !== 'invite_hash') return removalOutcome('blocked');
    const resolved = await account.inspect({ kind: job.target_kind, value: job.target_value, chatId: '' });
    if (resolved.status !== targetStatus.joined || !resolved.chatId) return removalOutcome('waiting');
    chatId = resolved.chatId;
    await store.saveChatId(chatId);
  }
  let awaitingApproval = job.check_approval;
  const result = await account.leaveGroup(chatId, awaitingApproval ? async () => {
    await store.clearApproval();
    awaitingApproval = false;
  } : undefined);
  const outcome = removalOutcome(result, awaitingApproval);
  if (outcome.status === targetStatus.removed) await store.complete(chatId);
  return outcome;
}

export async function executeRemoval(job, store, targetAccount) {
  let outcome;
  try {
    outcome = await leave(job, store, targetAccount(job.account));
  } catch (error) {
    outcome = removalFailure(error);
  }
  if (outcome.status !== targetStatus.removed) await store.reschedule(outcome);
}

export async function processTargetRemoval(pool, monitor) {
  const online = monitor.connectedSessions();
  if (!online.length) return false;
  return withNextRemoval(pool, online, (job, store, signal) =>
    executeRemoval(job, store, name => monitor.targetAccount(name, signal)));
}
