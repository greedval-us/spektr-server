import { targetStatus, canAttemptJoin } from '../../../contracts/targets.js';
import type { TargetRow, Target } from './target.ts';
import { formatInviteLink } from './reference.ts';

export function target(row: TargetRow): Target {
  const result: Target = {
    id: row.id,
    reference: row.target_kind === 'chat_id' ? row.title || row.chat_id || ''
      : row.target_kind === 'username' ? '@' + row.target_value : formatInviteLink(row.target_value),
    accountName: row.account ?? '',
    status: row.status,
    chatId: row.chat_id ?? '',
  };
  if (row.status === targetStatus.awaitingApproval && row.next_join_at) {
    result.nextCheckAt = row.next_join_at.toISOString();
  }
  if (row.status === targetStatus.removeFailed || row.status === targetStatus.failed) {
    if (row.status === targetStatus.failed) result.attemptCount = row.join_failures;
    result.failureReason = row.failure_reason || 'failed';
  } else if (row.join_failures && (canAttemptJoin(row.status) || row.status === targetStatus.awaitingApproval)) {
    result.attemptCount = row.join_failures;
    result.failureReason = row.failure_reason || 'temporary';
    if (!result.nextCheckAt && row.next_join_at) result.nextAttemptAt = row.next_join_at.toISOString();
  }
  return result;
}
