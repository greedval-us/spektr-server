import { isPositiveId } from '../validation.js';
import { validateAccountName } from '../config/index.js';
import { formatInviteLink } from '../telegram/target-reference.js';

export const operationCodes = new Set([
  'ABORTED', 'ALREADY_EXISTS', 'CANCELLED', 'DEADLINE_EXCEEDED', 'FAILED_PRECONDITION',
  'INVALID_ARGUMENT', 'NOT_FOUND', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'UNAVAILABLE',
]);

export function failure(code) {
  return Object.assign(new Error(code), { code });
}

export function positiveId(id) {
  if (!isPositiveId(id)) {
    throw failure('INVALID_ARGUMENT');
  }
  return id;
}

export function requireChatId(chatId) {
  if (typeof chatId !== 'string' || !/^-[1-9]\d{0,18}$/.test(chatId) || BigInt(chatId) < -9223372036854775808n) {
    throw failure('INVALID_ARGUMENT');
  }
}

export function requireAccountName(accountName) {
  try {
    validateAccountName(accountName);
  } catch {
    throw failure('INVALID_ARGUMENT');
  }
}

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
  if (row.status === 'awaiting_approval') {
    const check = { nextCheckAt: row.next_join_at.toISOString() };
    if (row.join_failures) Object.assign(check, { attemptCount: row.join_failures, failureReason: row.failure_reason || 'temporary' });
    return check;
  }
  if (row.status === 'remove_failed') return { failureReason: row.failure_reason || 'failed' };
  if (row.status === 'failed') return { attemptCount: row.join_failures, failureReason: row.failure_reason || 'failed' };
  if (!row.join_failures || !['pending', 'assigned', 'joining'].includes(row.status)) return {};
  return { attemptCount: row.join_failures, failureReason: row.failure_reason || 'temporary',
    nextAttemptAt: row.next_join_at.toISOString() };
}

export function targetReference(row) {
  return { kind: row.target_kind, value: row.target_value, chatId: row.chat_id ?? '' };
}
