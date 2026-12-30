import { isValidAccountName } from '../contracts/telegram.js';

type Level = 'info' | 'warn' | 'error';
type Output = Record<Level, (line: string) => void>;
type Definition = readonly [Level, string, ('account' | 'connection' | 'scan' | 'boundary')?];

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
  'telegram.discussion.seek.unresolved': ['warn', 'Discussion boundary deferred for {account}', 'boundary'],
  'telegram.discussion.hints.load': ['warn', 'Не удалось загрузить статистику обсуждений. Обход продолжится по текущим данным.'],
  'telegram.discussion.hints.save': ['warn', 'Не удалось сохранить статистику обсуждений. Позиции чтения сохраняются отдельно.'],
  'telegram.unread.wait.failed': ['warn', 'Не удалось сохранить срок паузы Telegram для чтения.'],
  'telegram.unread.scan.failed': ['warn', 'Не удалось завершить проверку непрочитанных сообщений для {account}.', 'scan'],
} as const satisfies Record<string, Definition>;

export type LogEvent = keyof typeof catalog;
export const logEvents = Object.freeze(Object.keys(catalog) as LogEvent[]);

const reasons = new Set(['empty','wrong_peer','invalid','not_before','no_progress','empty_page','stale_page']);
type LogContext = {
  boundary: { accountName: string; reason: string; attempt: number };
  scan: ScanLog;
  account: { accountName: string };
  connection: { accountName: string; code: unknown };
};

type LogCall = {
  [Event in LogEvent]: (typeof catalog)[Event] extends readonly [Level, string, infer Kind extends keyof LogContext]
    ? [event: Event, context: LogContext[Kind]]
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

type ScanLog = {
  accountName: string; scanId: string; completedChats: number; retryAt: number;
  stage?: string; method?: string; code?: string; attempt?: number;
};

const stages = new Set(['wait', 'snapshot', 'dialogs', 'history', 'replies', 'discussion', 'visitor']);
const methods = new Set(['messages.GetDialogs', 'messages.GetHistory', 'messages.GetReplies', 'messages.GetForumTopics',
  'messages.GetFullChat', 'channels.GetParticipant', 'channels.GetFullChannel', 'messages.GetDiscussionMessage']);
const scanCodes = new Set([...connectionCodes, 'TIMEOUT', 'RPC_CALL_FAIL', 'RPC_MCGET_FAIL', 'INTERNAL',
  'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'ENOTFOUND']);

function scanFields(fields: Partial<ScanLog>) {
  const { scanId, completedChats, stage, method, code, attempt, retryAt } = fields;
  return JSON.stringify({
    scanId: typeof scanId === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(scanId) ? scanId : 'unknown',
    stage: stage && stages.has(stage) ? stage : 'unknown',
    method: method && methods.has(method) ? method : 'none',
    code: code && scanCodes.has(code) ? code : 'UNAVAILABLE',
    completedChats: Number.isSafeInteger(completedChats) ? completedChats : 0,
    attempt: attempt === 2 ? 2 : 1,
    retryAt: typeof retryAt === 'number' && Number.isSafeInteger(retryAt) && retryAt >= 0 && retryAt <= 8640000000000000
      ? new Date(retryAt).toISOString() : null,
  });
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
      if (fields === 'boundary') {
        const { reason, attempt } = (context ?? {}) as LogContext['boundary'];
        message += ' ' + (reasons.has(reason) ? reason : 'unknown') + ' ' + (Number.isSafeInteger(attempt) ? attempt : 0);
      }
      if (fields === 'scan') message += ' ' + scanFields(context ?? {});
      if (fields === 'connection') {
        const code = context && typeof context === 'object' && 'code' in context ? context.code : undefined;
        message = message.replace('{code}', connectionCode(code));
      }
    }
    output[level](`[${event}] ${message}`);
  };
}

export const logEvent = createLogger(console);
