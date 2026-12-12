// @ts-check
import { loginReasons } from '../../../../contracts/transport.js';
import { loginErrorMessages } from '../../../../resources/errors.js';
import { effectiveFloodWaitSeconds } from '../../../../telegram/flood-wait.js';
import { accountRestriction, floodWait, rpcErrorName } from '../../../../telegram/group-errors.js';

/** @typedef {keyof typeof loginErrorMessages} LoginCode */
/** @typedef {keyof typeof loginReasons} LoginReason */
/** @typedef {Error & {code:LoginCode, loginReason?:LoginReason, retryAfterSeconds?:number}} LoginFailure */

/** @type {Map<string, LoginCode>} */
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

/** @param {unknown} reason @returns {reason is LoginReason} */
function isLoginReason(reason) {
  return typeof reason === 'string' && Object.hasOwn(loginReasons, reason);
}

/** @param {LoginCode} code @param {unknown} [reason] @returns {LoginFailure} */
export function loginFailure(code, reason) {
  /** @type {LoginFailure} */
  const error = Object.assign(new Error(loginErrorMessages[code]), { code });
  if (isLoginReason(reason) && loginReasons[reason] === code) error.loginReason = reason;
  return error;
}

/** @param {unknown} error @returns {error is {code:LoginCode, loginReason?:unknown}} */
export function isLoginFailure(error) {
  return error !== null && typeof error === 'object' && 'code' in error &&
    typeof error.code === 'string' && Object.hasOwn(loginErrorMessages, error.code);
}

/** @param {unknown} error @returns {LoginFailure} */
export function fromTelegram(error) {
  if (isLoginFailure(error)) return loginFailure(error.code, error.loginReason);
  if (accountRestriction(error)) return loginFailure('PERMISSION_DENIED');
  const name = rpcErrorName(error);
  const wait = floodWait(error);
  if (wait || ['PHONE_NUMBER_FLOOD', 'PHONE_PASSWORD_FLOOD'].includes(name)) {
    return Object.assign(loginFailure('RESOURCE_EXHAUSTED'), { retryAfterSeconds: effectiveFloodWaitSeconds(wait) });
  }
  const code = codes.get(name) ?? 'UNAVAILABLE';
  if (code === 'UNAUTHENTICATED') return loginFailure(code, 'invalid_answer');
  if (code === 'DEADLINE_EXCEEDED') return loginFailure(code, 'expired_code');
  if (['PHONE_NOT_OCCUPIED', 'PHONE_NUMBER_UNOCCUPIED'].includes(name)) {
    return loginFailure(code, 'unregistered');
  }
  return loginFailure(code);
}
