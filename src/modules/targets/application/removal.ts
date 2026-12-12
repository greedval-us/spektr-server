import { targetStatus } from '../../../contracts/targets.js';
import { removalFailure, removalOutcome } from '../domain/removal-policy.ts';
import type { DepartureAccount } from '../ports/accounts.ts';
import type { RemovalJob, RemovalStore } from '../ports/maintenance.ts';

async function leave(job: RemovalJob, store: RemovalStore, account: DepartureAccount) {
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

export async function executeRemoval(job: RemovalJob, store: RemovalStore, targetAccount: (name: string) => DepartureAccount) {
  let outcome;
  try {
    outcome = await leave(job, store, targetAccount(job.account));
  } catch (error) {
    outcome = removalFailure(error);
  }
  if (outcome.status !== targetStatus.removed) await store.reschedule(outcome);
}
