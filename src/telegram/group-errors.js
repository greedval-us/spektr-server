/** @typedef {import('../modules/targets/domain/target.ts').OperationError['code']} ErrorCode */
/** @typedef {[code: ErrorCode, reason?: string]} Failure */
import { FloodTestPhoneWaitError, FloodWaitError } from 'teleproto/errors';
import { validFloodWaitSeconds } from './flood-wait.js';

// Only these errors cross the Telegram boundary. Never retain SDK messages,
// request objects or invite hashes in a queue error.
export class GroupOperationError extends Error {
  /** @param {ErrorCode} code @param {string} [reason] @param {number} [retryAfterSeconds] */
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

/** @param {unknown} error */
export function rpcErrorName(error) {
  return error && typeof error === 'object' && 'errorMessage' in error && typeof error.errorMessage === 'string'
    ? error.errorMessage : '';
}

/** @param {unknown} error */
function rpcErrorCode(error) {
  if (!error || typeof error !== 'object' || !('code' in error)) return;
  if (typeof error.code === 'number' || typeof error.code === 'string') return error.code;
}

/** @param {unknown} error @returns {import('../modules/matches/ports/history.ts').Restriction['reason'] | undefined} */
export function accountRestriction(error) {
  switch (rpcErrorName(error)) {
    case 'FROZEN_METHOD_INVALID':
    case 'FROZEN_PARTICIPANT_MISSING':
      return 'FROZEN_METHOD_INVALID';
    case 'PEER_FLOOD':
      return 'PEER_FLOOD';
  }
}

/** @param {unknown} error */
export function floodWait(error) {
  if (accountRestriction(error)) return;
  const typed = error instanceof FloodWaitError || error instanceof FloodTestPhoneWaitError;
  const match = /^FLOOD_(?:PREMIUM_|TEST_PHONE_)?WAIT_(\d+)$/.exec(rpcErrorName(error));
  if (typed || match) {
    const seconds = typed ? error.seconds : Number(match?.[1]);
    if (validFloodWaitSeconds(seconds)) {
      return new GroupOperationError('RESOURCE_EXHAUSTED', undefined, seconds);
    }
    // Pause the account when the reported wait cannot be represented in storage.
    return capacityError();
  }
  const code = rpcErrorCode(error);
  if (code === 420 || code === 429) {
    return Object.assign(new GroupOperationError('RESOURCE_EXHAUSTED'), { retryable: true });
  }
}

// Each mapping produces a fresh error. Retry state belongs to a single request.
/** @type {Map<string, Failure>} */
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

/** @type {[number | string, Failure][]} */
const fallbackCodes = [
  [403, ['PERMISSION_DENIED']],
  [401, ['FAILED_PRECONDITION', 'session_unauthorized']],
  [400, ['FAILED_PRECONDITION']],
  [406, ['FAILED_PRECONDITION']],
  ['INVALID_ARGUMENT', ['INVALID_ARGUMENT']],
  ['FAILED_PRECONDITION', ['FAILED_PRECONDITION']],
];
const codeErrors = new Map(fallbackCodes);

/** @param {unknown} error */
export function safeError(error) {
  if (error instanceof GroupOperationError) return error;
  const name = rpcErrorName(error);
  if (name === 'CHANNELS_TOO_MUCH' || name === 'USER_CHANNELS_TOO_MUCH') return capacityError();
  const named = namedErrors.get(name);
  if (named) return new GroupOperationError(...named);
  const wait = floodWait(error);
  if (wait) return wait;
  const code = rpcErrorCode(error);
  const fallback = code !== undefined && codeErrors.get(code);
  if (fallback) return new GroupOperationError(...fallback);
  const timeout = name === 'TIMEOUT' || code === 'ETIMEDOUT' ||
    (error && typeof error === 'object' && 'name' in error && error.name === 'TimeoutError');
  return new GroupOperationError(timeout ? 'DEADLINE_EXCEEDED' : 'UNAVAILABLE');
}
