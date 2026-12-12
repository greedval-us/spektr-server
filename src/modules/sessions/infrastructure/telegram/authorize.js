// @ts-check
/** @import { LoginRequest, Credentials } from '../../ports/accounts.ts' */
/** @import { RecordTelegramError } from '../../ports/telegram-journal.ts' */
import { Logger, TelegramClient } from 'teleproto';
import { LogLevel } from 'teleproto/extensions/Logger';
import { StringSession } from 'teleproto/sessions';
import { telegramConfig, telegramRpc } from '../../../../config/telegram.js';
import { loginFailure as failure, isLoginFailure, fromTelegram } from './login-errors.js';

/** @param {AbortSignal} signal */
function aborted(signal) {
  /** @type {unknown} */
  const reason = signal.reason;
  const expired = reason !== null && typeof reason === 'object' &&
    (('name' in reason && reason.name === 'TimeoutError') || ('code' in reason && reason.code === 'DEADLINE_EXCEEDED'));
  return failure(expired ? 'DEADLINE_EXCEEDED' : 'CANCELLED');
}

/**
 * @param {Omit<LoginRequest,'signal'> & Credentials & {
 *   signal?: AbortSignal, recordError?: RecordTelegramError | undefined, onWait?: (seconds:number) => Promise<string>
 * }} options
 */
export async function authorizeTelegram({ apiId, apiHash, accountName, phoneNumber, ask, recordError, onWait,
  signal = AbortSignal.timeout(telegramConfig.loginTimeoutMs) }) {
  if (signal.aborted) throw aborted(signal);
  if (!phoneNumber || typeof phoneNumber !== 'string') throw failure('INVALID_ARGUMENT');
  if (!apiId || !apiHash) throw failure('FAILED_PRECONDITION');
  const session = new StringSession('');
  const client = new TelegramClient(session, apiId, apiHash, {
    baseLogger: new Logger(LogLevel.NONE),
    connectionRetries: telegramConfig.connectionRetries,
    floodSleepThreshold: telegramRpc.floodSleepThreshold,
  });
  /** @type {PromiseWithResolvers<never>} */
  const interrupted = Promise.withResolvers();
  const onAbort = () => interrupted.reject(aborted(signal));
  signal.addEventListener('abort', onAbort, { once: true });

  /** @param {Parameters<LoginRequest['ask']>[0]} kind */
  async function challenge(kind) {
    if (signal.aborted) throw aborted(signal);
    const answer = await Promise.race([ask(kind), interrupted.promise]);
    if (typeof answer !== 'string' || !answer.length) {
      throw failure(kind === 'EMAIL_ADDRESS' ? 'INVALID_ARGUMENT' : 'UNAUTHENTICATED');
    }
    return answer;
  }

  /** @type {unknown} */
  let stepError;
  try {
    await Promise.race([client.start({
      phoneNumber: async () => phoneNumber,
      phoneCode: () => challenge('PHONE_CODE'),
      // Teleproto invokes this only for AuthorizationSignUpRequired. Never create an account.
      firstAndLastNames: async () => { throw failure('FAILED_PRECONDITION', 'unregistered'); },
      password: () => challenge('PASSWORD'),
      emailAddress: () => challenge('EMAIL_ADDRESS'),
      emailVerification: () => challenge('EMAIL_CODE'),
      onError: async error => {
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
    if (!isLoginFailure(original)) {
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
