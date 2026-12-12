import { loginReasons } from '../../../../contracts/transport.js';
import { loginErrorMessages } from '../../../../resources/errors.js';
import { effectiveFloodWaitSeconds } from '../../../../telegram/flood-wait.js';
import { accountRestriction, floodWait } from '../../../targets/infrastructure/telegram/group-errors.js';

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

export function loginFailure(code, reason) {
  const error = Object.assign(new Error(loginErrorMessages[code]), { code });
  if (Object.hasOwn(loginReasons, reason) && loginReasons[reason] === code) error.loginReason = reason;
  return error;
}

export function isLoginFailure(error) {
  return typeof error?.code === 'string' && Object.hasOwn(loginErrorMessages, error.code);
}

export function fromTelegram(error) {
  if (isLoginFailure(error)) return loginFailure(error.code, error.loginReason);
  if (accountRestriction(error)) return loginFailure('PERMISSION_DENIED');
  const wait = floodWait(error);
  if (wait || ['PHONE_NUMBER_FLOOD', 'PHONE_PASSWORD_FLOOD'].includes(error?.errorMessage)) {
    return Object.assign(loginFailure('RESOURCE_EXHAUSTED'), { retryAfterSeconds: effectiveFloodWaitSeconds(wait) });
  }
  const code = codes.get(error?.errorMessage) ?? 'UNAVAILABLE';
  if (code === 'UNAUTHENTICATED') return loginFailure(code, 'invalid_answer');
  if (code === 'DEADLINE_EXCEEDED') return loginFailure(code, 'expired_code');
  if (['PHONE_NOT_OCCUPIED', 'PHONE_NUMBER_UNOCCUPIED'].includes(error?.errorMessage)) {
    return loginFailure(code, 'unregistered');
  }
  return loginFailure(code);
}
