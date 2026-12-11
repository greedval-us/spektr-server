import { Logger, TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { joinRetry, telegramConfig, telegramRpc } from '../config/telegram.js';
import { loginErrorMessages } from '../resources/errors.js';
import { accountRestriction, floodWait } from './group-errors.js';

function failure(code) {
  return Object.assign(new Error(loginErrorMessages[code]), { code });
}

function fromTelegram(error) {
  if (typeof error?.code === 'string' && Object.hasOwn(loginErrorMessages, error.code)) return failure(error.code);
  if (accountRestriction(error)) return failure('PERMISSION_DENIED');
  const wait = floodWait(error);
  if (wait || ['PHONE_NUMBER_FLOOD', 'PHONE_PASSWORD_FLOOD'].includes(error?.errorMessage)) {
    const seconds = wait?.accountAtCapacity ? 2_147_483_647 : wait?.retryAfterSeconds ?? joinRetry.defaultFloodWaitSeconds;
    return Object.assign(failure('RESOURCE_EXHAUSTED'), { retryAfterSeconds: Math.max(1, seconds) });
  }
  switch (error?.errorMessage) {
    case 'PHONE_NUMBER_INVALID':
    case 'EMAIL_INVALID':
    case 'EMAIL_NOT_ALLOWED':
      return failure('INVALID_ARGUMENT');
    case 'CODE_INVALID':
    case 'PHONE_CODE_EMPTY':
    case 'PHONE_CODE_INVALID':
    case 'PASSWORD_HASH_INVALID':
      return failure('UNAUTHENTICATED');
    case 'PHONE_CODE_EXPIRED':
    case 'PHONE_HASH_EXPIRED':
    case 'EMAIL_VERIFY_EXPIRED':
      return failure('DEADLINE_EXCEEDED');
    case 'PHONE_NUMBER_BANNED':
      return failure('PERMISSION_DENIED');
    case 'API_ID_INVALID':
    case 'API_ID_PUBLISHED_FLOOD':
    case 'PHONE_NOT_OCCUPIED':
    case 'PHONE_NUMBER_UNOCCUPIED':
      return failure('FAILED_PRECONDITION');
    default:
      if (typeof error?.message === 'string' && error.message.startsWith('No account is registered with this phone number:')) {
        return failure('FAILED_PRECONDITION');
      }
      return failure('UNAVAILABLE');
  }
}

function aborted(signal) {
  return failure(signal.reason?.name === 'TimeoutError' || signal.reason?.code === 'DEADLINE_EXCEEDED'
    ? 'DEADLINE_EXCEEDED' : 'CANCELLED');
}

export async function authorizeTelegram({ apiId, apiHash, accountName, phoneNumber, ask, recordError, onWait,
  signal = AbortSignal.timeout(telegramConfig.loginTimeoutMs) }) {
  if (signal.aborted) throw aborted(signal);
  if (!phoneNumber || typeof phoneNumber !== 'string') throw failure('INVALID_ARGUMENT');
  if (!apiId || !apiHash) throw failure('FAILED_PRECONDITION');
  const session = new StringSession('');
  const client = new TelegramClient(session, apiId, apiHash, {
    baseLogger: new Logger('none'),
    connectionRetries: telegramConfig.connectionRetries,
    floodSleepThreshold: telegramRpc.floodSleepThreshold,
  });
  const interrupted = Promise.withResolvers();
  const onAbort = () => interrupted.reject(aborted(signal));
  signal.addEventListener('abort', onAbort, { once: true });

  async function challenge(kind) {
    if (signal.aborted) throw aborted(signal);
    const answer = await Promise.race([ask(kind), interrupted.promise]);
    if (typeof answer !== 'string' || !answer.length) {
      throw failure(kind === 'EMAIL_ADDRESS' ? 'INVALID_ARGUMENT' : 'UNAUTHENTICATED');
    }
    return answer;
  }

  let stepError;
  try {
    await Promise.race([client.start({
      phoneNumber: () => phoneNumber,
      phoneCode: () => challenge('PHONE_CODE'),
      password: () => challenge('PASSWORD'),
      emailAddress: () => challenge('EMAIL_ADDRESS'),
      emailVerification: () => challenge('EMAIL_CODE'),
      onError: error => {
        // Returning true makes Teleproto replace the RPC failure with AUTH_USER_CANCEL.
        stepError = error;
        return true;
      },
    }), interrupted.promise]);
    if (signal.aborted) throw aborted(signal);
    const saved = session.save();
    if (!saved) throw failure('UNAVAILABLE');
    return saved;
  } catch (error) {
    const original = stepError ?? error;
    const reported = fromTelegram(original);
    if (signal.aborted && !reported.retryAfterSeconds) throw aborted(signal);
    const retryAt = reported.retryAfterSeconds ? await onWait?.(reported.retryAfterSeconds) : undefined;
    if (!(typeof original?.code === 'string' && Object.hasOwn(loginErrorMessages, original.code))) {
      await recordError?.({ operation: 'login', accountName, error: original, retryAt });
    }
    throw reported;
  } finally {
    try {
      // destroy() immediately marks the client as destroyed. A stalled socket
      // must not keep an expired RPC waiting for asynchronous teardown.
      await Promise.race([client.destroy(), interrupted.promise]).catch(() => {});
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
}
