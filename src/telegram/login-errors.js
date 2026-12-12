import { loginErrorMessages } from '../resources/errors.js';
import { effectiveFloodWaitSeconds } from './flood-wait.js';
import { accountRestriction, floodWait } from './group-errors.js';

const codes = new Map([
  ['PHONE_NUMBER_INVALID', 'INVALID_ARGUMENT'],
  ['EMAIL_INVALID', 'INVALID_ARGUMENT'],
  ['EMAIL_NOT_ALLOWED', 'INVALID_ARGUMENT'],
  ['CODE_INVALID', 'UNAUTHENTICATED'],
  ['PHONE_CODE_EMPTY', 'UNAUTHENTICATED'],
  ['PHONE_CODE_INVALID', 'UNAUTHENTICATED'],
  ['PASSWORD_HASH_INVALID', 'UNAUTHENTICATED'],
  ['PHONE_CODE_EXPIRED', 'DEADLINE_EXCEEDED'],
  ['PHONE_HASH_EXPIRED', 'DEADLINE_EXCEEDED'],
  ['EMAIL_VERIFY_EXPIRED', 'DEADLINE_EXCEEDED'],
  ['PHONE_NUMBER_BANNED', 'PERMISSION_DENIED'],
  ['API_ID_INVALID', 'FAILED_PRECONDITION'],
  ['API_ID_PUBLISHED_FLOOD', 'FAILED_PRECONDITION'],
  ['PHONE_NOT_OCCUPIED', 'FAILED_PRECONDITION'],
  ['PHONE_NUMBER_UNOCCUPIED', 'FAILED_PRECONDITION'],
]);

export function loginFailure(code) {
  return Object.assign(new Error(loginErrorMessages[code]), { code });
}

export function isLoginFailure(error) {
  return typeof error?.code === 'string' && Object.hasOwn(loginErrorMessages, error.code);
}

function fallbackCode(error) {
  // Teleproto also raises a plain Error for an unregistered phone during sign-in.
  const unregistered = typeof error?.message === 'string' &&
    error.message.startsWith('No account is registered with this phone number:');
  return unregistered ? 'FAILED_PRECONDITION' : 'UNAVAILABLE';
}

export function fromTelegram(error) {
  if (isLoginFailure(error)) return loginFailure(error.code);
  if (accountRestriction(error)) return loginFailure('PERMISSION_DENIED');
  const wait = floodWait(error);
  if (wait || ['PHONE_NUMBER_FLOOD', 'PHONE_PASSWORD_FLOOD'].includes(error?.errorMessage)) {
    return Object.assign(loginFailure('RESOURCE_EXHAUSTED'), { retryAfterSeconds: effectiveFloodWaitSeconds(wait) });
  }
  return loginFailure(codes.get(error?.errorMessage) ?? fallbackCode(error));
}
