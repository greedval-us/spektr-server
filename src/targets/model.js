import { targetStatus, canAttemptJoin } from '../contracts/targets.js';
import { formatInviteLink } from '../telegram/target-reference.js';

export { failure } from '../errors.js';
export { positiveId, requireAccountName, requireChatId } from '../request-validation.js';

export const operationCodes = new Set([
  'ABORTED', 'ALREADY_EXISTS', 'CANCELLED', 'DEADLINE_EXCEEDED', 'FAILED_PRECONDITION',
  'INVALID_ARGUMENT', 'NOT_FOUND', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'UNAVAILABLE',
]);

export function target(row) {
  const reference = row.target_kind === 'username' ? '@' + row.target_value : formatInviteLink(row.target_value);
  return {
    id: row.id,
    reference: row.target_kind === 'chat_id' ? row.title || row.chat_id : reference,
    accountName: row.account ?? '',
    status: row.status,
    chatId: row.chat_id ?? '',
    ...retryDetails(row),
  };
}

function retryDetails(row) {
  if (row.status === targetStatus.awaitingApproval) {
    const check = { nextCheckAt: row.next_join_at.toISOString() };
    if (row.join_failures) Object.assign(check, { attemptCount: row.join_failures, failureReason: row.failure_reason || 'temporary' });
    return check;
  }
  if (row.status === targetStatus.removeFailed) return { failureReason: row.failure_reason || 'failed' };
  if (row.status === targetStatus.failed) return { attemptCount: row.join_failures, failureReason: row.failure_reason || 'failed' };
  if (!row.join_failures || !canAttemptJoin(row.status)) return {};
  return { attemptCount: row.join_failures, failureReason: row.failure_reason || 'temporary',
    nextAttemptAt: row.next_join_at.toISOString() };
}

export function targetReference(row) {
  return { kind: row.target_kind, value: row.target_value, chatId: row.chat_id ?? '' };
}
