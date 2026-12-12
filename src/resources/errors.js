export const rpcErrorMessages = Object.freeze({
  INVALID_ARGUMENT: 'Invalid session request.',
  UNAUTHENTICATED: 'Authentication failed.',
  PERMISSION_DENIED: 'Permission denied.',
  ALREADY_EXISTS: 'Session already exists.',
  NOT_FOUND: 'Session not found.',
  FAILED_PRECONDITION: 'Session cannot be used.',
  ABORTED: 'Session operation interrupted.',
  RESOURCE_EXHAUSTED: 'Session request limit reached.',
  OUT_OF_RANGE: 'Feed entry requires streaming.',
  UNAVAILABLE: 'Session service unavailable.',
  CANCELLED: 'Session request cancelled.',
  DEADLINE_EXCEEDED: 'Session request expired.',
  INTERNAL: 'Session operation failed.',
});

export const loginErrorMessages = Object.freeze({
  INVALID_ARGUMENT: 'Проверьте номер телефона или адрес электронной почты.',
  UNAUTHENTICATED: 'Telegram отклонил код или пароль. Начните вход заново.',
  DEADLINE_EXCEEDED: 'Срок действия запроса истёк. Начните вход заново.',
  RESOURCE_EXHAUSTED: 'Telegram ограничил число попыток. Повторите вход позже.',
  PERMISSION_DENIED: 'Telegram запретил вход для этого аккаунта.',
  FAILED_PRECONDITION: 'Проверьте регистрацию аккаунта и параметры приложения Telegram.',
  UNAVAILABLE: 'Не удалось завершить вход через Telegram. Повторите попытку позже.',
  CANCELLED: 'Вход отменён.',
});
