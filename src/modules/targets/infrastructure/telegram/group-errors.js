import { FloodTestPhoneWaitError, FloodWaitError } from 'teleproto/errors';
import { validFloodWaitSeconds } from '../../../../telegram/flood-wait.js';

// Only these errors cross the Telegram boundary. Never retain SDK messages,
// request objects or invite hashes in a queue error.
export class GroupOperationError extends Error {
  constructor(code, reason, retryAfterSeconds) {
    super('Telegram group operation failed.');
    this.code = code;
    this.retryable = retryAfterSeconds !== undefined || code === 'UNAVAILABLE' || code === 'DEADLINE_EXCEEDED';
    if (reason) this.failureReason = reason;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

function capacityError() {
  return Object.assign(new GroupOperationError('RESOURCE_EXHAUSTED'), { accountAtCapacity: true });
}

export function accountRestriction(error) {
  switch (error?.errorMessage) {
    case 'FROZEN_METHOD_INVALID':
    case 'FROZEN_PARTICIPANT_MISSING':
      return 'FROZEN_METHOD_INVALID';
    case 'PEER_FLOOD':
      return 'PEER_FLOOD';
  }
}

export function floodWait(error) {
  if (accountRestriction(error)) return;
  const typed = error instanceof FloodWaitError || error instanceof FloodTestPhoneWaitError;
  const match = /^FLOOD_(?:PREMIUM_|TEST_PHONE_)?WAIT_(\d+)$/.exec(error?.errorMessage);
  if (typed || match) {
    const seconds = typed ? error.seconds : Number(match[1]);
    if (validFloodWaitSeconds(seconds)) {
      return new GroupOperationError('RESOURCE_EXHAUSTED', undefined, seconds);
    }
    // Pause the account when the reported wait cannot be represented in storage.
    return capacityError();
  }
  if (error?.code === 420 || error?.code === 429) {
    return Object.assign(new GroupOperationError('RESOURCE_EXHAUSTED'), { retryable: true });
  }
}

// Each mapping produces a fresh error. Retry state belongs to a single request.
const namedErrors = new Map([
  ['INVITE_HASH_EXPIRED', ['NOT_FOUND', 'expired_invite']],
  ['USERNAME_NOT_OCCUPIED', ['NOT_FOUND']],
  ['INVITE_HASH_INVALID', ['NOT_FOUND']],
  ['USERNAME_INVALID', ['INVALID_ARGUMENT']],
  ['INVITE_HASH_EMPTY', ['INVALID_ARGUMENT']],
  ['CHANNEL_INVALID', ['INVALID_ARGUMENT']],
  ['CHAT_INVALID', ['INVALID_ARGUMENT']],
  ['USERS_TOO_MUCH', ['RESOURCE_EXHAUSTED', 'group_full']],
  ['FROZEN_METHOD_INVALID', ['PERMISSION_DENIED', 'account_frozen']],
  ['FROZEN_PARTICIPANT_MISSING', ['PERMISSION_DENIED', 'account_frozen']],
  ['PEER_FLOOD', ['PERMISSION_DENIED', 'restricted']],
  ['CHANNEL_PRIVATE', ['PERMISSION_DENIED']],
  ['USER_BANNED_IN_CHANNEL', ['PERMISSION_DENIED']],
  ['STARS_PAYMENT_REQUIRED', ['FAILED_PRECONDITION', 'payment_required']],
  ['CHANNEL_MONOFORUM_UNSUPPORTED', ['FAILED_PRECONDITION', 'not_a_group']],
]);

const codeErrors = new Map([
  [403, ['PERMISSION_DENIED']],
  [401, ['FAILED_PRECONDITION', 'session_unauthorized']],
  [400, ['FAILED_PRECONDITION']],
  [406, ['FAILED_PRECONDITION']],
  ['INVALID_ARGUMENT', ['INVALID_ARGUMENT']],
  ['FAILED_PRECONDITION', ['FAILED_PRECONDITION']],
]);

export function safeError(error) {
  if (error instanceof GroupOperationError) return error;
  const name = error?.errorMessage;
  if (name === 'CHANNELS_TOO_MUCH' || name === 'USER_CHANNELS_TOO_MUCH') return capacityError();
  const named = namedErrors.get(name);
  if (named) return new GroupOperationError(...named);
  const wait = floodWait(error);
  if (wait) return wait;
  const fallback = codeErrors.get(error?.code);
  if (fallback) return new GroupOperationError(...fallback);
  return new GroupOperationError(error?.name === 'TimeoutError' ? 'DEADLINE_EXCEEDED' : 'UNAVAILABLE');
}
