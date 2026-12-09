import { FloodTestPhoneWaitError, FloodWaitError } from 'teleproto/errors';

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

function floodWait(error) {
  const typed = error instanceof FloodWaitError || error instanceof FloodTestPhoneWaitError;
  const match = /^FLOOD_(?:PREMIUM_|TEST_PHONE_)?WAIT_(\d+)$/.exec(error?.errorMessage);
  if (typed || match) {
    const seconds = typed ? error.seconds : Number(match[1]);
    if (Number.isInteger(seconds) && seconds >= 0 && seconds <= 2_147_483_647) {
      return new GroupOperationError('RESOURCE_EXHAUSTED', undefined, seconds);
    }
    // Pause the account when the reported wait cannot be represented in storage.
    return capacityError();
  }
  if (error?.code === 420 || error?.code === 429) {
    return Object.assign(new GroupOperationError('RESOURCE_EXHAUSTED'), { retryable: true });
  }
}

export function safeError(error) {
  if (error instanceof GroupOperationError) return error;
  switch (error?.errorMessage) {
    case 'INVITE_HASH_EXPIRED':
      return new GroupOperationError('NOT_FOUND', 'expired_invite');
    case 'USERNAME_NOT_OCCUPIED':
    case 'INVITE_HASH_INVALID':
      return new GroupOperationError('NOT_FOUND');
    case 'USERNAME_INVALID':
    case 'INVITE_HASH_EMPTY':
    case 'CHANNEL_INVALID':
    case 'CHAT_INVALID':
      return new GroupOperationError('INVALID_ARGUMENT');
    case 'CHANNELS_TOO_MUCH':
    case 'USER_CHANNELS_TOO_MUCH':
      return capacityError();
    case 'USERS_TOO_MUCH':
      return new GroupOperationError('RESOURCE_EXHAUSTED', 'group_full');
    case 'FROZEN_METHOD_INVALID':
      return new GroupOperationError('PERMISSION_DENIED', 'account_frozen');
    case 'CHANNEL_PRIVATE':
    case 'USER_BANNED_IN_CHANNEL':
    case 'PEER_FLOOD':
      return new GroupOperationError('PERMISSION_DENIED');
    case 'STARS_PAYMENT_REQUIRED':
      return new GroupOperationError('FAILED_PRECONDITION', 'payment_required');
    case 'CHANNEL_MONOFORUM_UNSUPPORTED':
      return new GroupOperationError('FAILED_PRECONDITION', 'not_a_group');
  }
  const wait = floodWait(error);
  if (wait) return wait;
  if (error?.code === 403) return new GroupOperationError('PERMISSION_DENIED');
  if (error?.code === 'INVALID_ARGUMENT') return new GroupOperationError('INVALID_ARGUMENT');
  if (error?.code === 401) return new GroupOperationError('FAILED_PRECONDITION', 'session_unauthorized');
  if (error?.code === 'FAILED_PRECONDITION' || error?.code === 400 || error?.code === 406) {
    return new GroupOperationError('FAILED_PRECONDITION');
  }
  if (error?.name === 'TimeoutError') return new GroupOperationError('DEADLINE_EXCEEDED');
  return new GroupOperationError('UNAVAILABLE');
}
