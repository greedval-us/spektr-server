import { isValidAccountName } from '../contracts/telegram.js';

type Level = 'info' | 'warn' | 'error';
type Output = Record<Level, (line: string) => void>;
type Definition = readonly [Level, string, ('account' | 'connection')?];

// The template and severity are always selected here, never by data returned
// from a database, Telegram or an RPC client.
const catalog = {
  'rules.refresh.failed': ['warn', 'Каталог сохранён, но правила не удалось обновить. Повторим попытку при следующей проверке.'],
  'workspace.retention.failed': ['error', 'Не удалось очистить устаревшие записи журнала.'],
  'workspace.audit.failed': ['error', 'Не удалось записать действие в журнал.'],
  'monitoring.refresh.failed': ['warn', 'Не удалось обновить правила или сценарии сбора. Повторим попытку при следующей проверке.'],
  'targets.queue.failed': ['warn', 'Не удалось обработать очередь вступления. Сервер повторит проверку.'],
  'database.idle.lost': ['error', 'Потеряно свободное соединение с PostgreSQL.'],
  'session.filename.invalid': ['warn', 'Пропущен файл сессии с недопустимым именем.'],
  'session.removal.failed': ['warn', 'Не удалось завершить удаление сессии {account}. Повторите удаление в клиенте.', 'account'],
  'session.restore.failed': ['warn', 'Не удалось подключить {account} ({code}).', 'connection'],
  'session.lock.lost': ['warn', 'Потеряна блокировка ключа Telegram в PostgreSQL. Сессия отключается.'],
  'session.close.failed': ['warn', 'Failed to close Telegram account {account}.', 'account'],
  'login.wait.database.failed': ['warn', 'Не удалось записать паузу входа в PostgreSQL. Сохраняем срок в каталоге сессий.'],
  'login.wait.backup.failed': ['warn', 'Не удалось записать резервный срок ожидания. Пауза сохранена в памяти.'],
  'login.release.failed': ['warn', 'Не удалось освободить попытку входа. Резерв снимется по таймеру.'],
  'telegram.connected': ['info', 'Telegram account {account} connected.', 'account'],
  'telegram.skipped': ['warn', 'Telegram account {account} skipped ({code}).', 'connection'],
  'telegram.authorization.lost': ['warn', 'Telegram account {account} lost authorization. Refresh its saved session.', 'account'],
  'telegram.client.failed': ['warn', 'Telegram client error for account {account}.', 'account'],
  'telegram.message.failed': ['error', 'Telegram message processing failed for account {account}.', 'account'],
  'telegram.edit.journal.failed': ['error', 'Локальный журнал правок недоступен. Проверьте каталог сессий и свободное место. Правки направляются в PostgreSQL.'],
  'telegram.journal.failed': ['warn', 'Не удалось записать ошибку Telegram API в PostgreSQL.'],
  'telegram.wait.failed': ['warn', 'Не удалось сохранить паузу Telegram. Повторим запись при следующем запросе.'],
  'telegram.limit.failed': ['warn', 'Не удалось сохранить ограничение Telegram. Сервер повторит запись при следующем запросе.'],
  'telegram.unread.wait.failed': ['warn', 'Не удалось сохранить срок паузы Telegram для чтения.'],
  'telegram.unread.scan.failed': ['warn', 'Не удалось завершить проверку непрочитанных сообщений. Сервер повторит проверку.'],
} as const satisfies Record<string, Definition>;

export type LogEvent = keyof typeof catalog;
export const logEvents = Object.freeze(Object.keys(catalog) as LogEvent[]);

type LogCall = {
  [Event in LogEvent]: (typeof catalog)[Event] extends readonly [Level, string, 'connection']
    ? [event: Event, context: { accountName: string; code: unknown }]
    : (typeof catalog)[Event] extends readonly [Level, string, 'account']
      ? [event: Event, context: { accountName: string }]
      : [event: Event]
}[LogEvent];

const connectionCodes = new Set([
  'ABORTED', 'CANCELLED', 'DEADLINE_EXCEEDED', 'FAILED_PRECONDITION', 'INVALID_ARGUMENT',
  'NOT_FOUND', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'UNAVAILABLE',
]);

function connectionCode(code: unknown) {
  if (code === 'ALREADY_EXISTS') return 'ALREADY_EXISTS, duplicate account or key';
  return typeof code === 'string' && connectionCodes.has(code) ? code : 'UNAVAILABLE';
}

export function createLogger(output: Output) {
  return (...[event, context]: LogCall): void => {
    // JavaScript callers also cross this boundary. Ignore unregistered events
    // and never forward the original context, exception, message or stack.
    if (typeof event !== 'string' || !Object.hasOwn(catalog, event)) return;
    const [level, template, fields] = catalog[event];
    let message: string = template;
    if (fields) {
      const name = context?.accountName;
      message = message.replace('{account}', isValidAccountName(name) ? JSON.stringify(name) : '<unknown>');
      if (fields === 'connection') {
        const code = context && typeof context === 'object' && 'code' in context ? context.code : undefined;
        message = message.replace('{code}', connectionCode(code));
      }
    }
    output[level](`[${event}] ${message}`);
  };
}

export const logEvent = createLogger(console);
