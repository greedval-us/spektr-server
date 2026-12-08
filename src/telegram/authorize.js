import { Logger, TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';

const descriptions = {
  INVALID_ARGUMENT: 'Проверьте номер телефона или адрес электронной почты.',
  UNAUTHENTICATED: 'Telegram отклонил код или пароль. Начните вход заново.',
  DEADLINE_EXCEEDED: 'Срок действия запроса истёк. Начните вход заново.',
  RESOURCE_EXHAUSTED: 'Telegram ограничил число попыток. Повторите вход позже.',
  PERMISSION_DENIED: 'Telegram запретил вход для этого аккаунта.',
  FAILED_PRECONDITION: 'Проверьте регистрацию аккаунта и параметры приложения Telegram.',
  UNAVAILABLE: 'Не удалось завершить вход через Telegram. Повторите попытку позже.',
  CANCELLED: 'Вход отменён.',
};

function failure(code) {
  return Object.assign(new Error(descriptions[code]), { code });
}

function fromTelegram(error) {
  if (typeof error?.code === 'string' && Object.hasOwn(descriptions, error.code)) return failure(error.code);
  if (error?.code === 420 || error?.code === 429) return failure('RESOURCE_EXHAUSTED');
  switch (error?.errorMessage) {
    case 'PHONE_NUMBER_FLOOD':
    case 'PHONE_PASSWORD_FLOOD':
      return failure('RESOURCE_EXHAUSTED');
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

export async function authorizeTelegram({ apiId, apiHash, phoneNumber, ask, signal = AbortSignal.timeout(300_000) }) {
  if (signal.aborted) throw aborted(signal);
  if (!phoneNumber || typeof phoneNumber !== 'string') throw failure('INVALID_ARGUMENT');
  if (!apiId || !apiHash) throw failure('FAILED_PRECONDITION');
  const session = new StringSession('');
  const client = new TelegramClient(session, apiId, apiHash, {
    baseLogger: new Logger('none'),
    connectionRetries: 3,
    floodSleepThreshold: 0,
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
        stepError = fromTelegram(error);
        return true;
      },
    }), interrupted.promise]);
    if (signal.aborted) throw aborted(signal);
    const saved = session.save();
    if (!saved) throw failure('UNAVAILABLE');
    return saved;
  } catch (error) {
    if (signal.aborted) throw aborted(signal);
    throw stepError ?? fromTelegram(error);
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
