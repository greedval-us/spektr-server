import { logEvent } from '../../../../shared/logger.ts';
import { Api } from 'teleproto';
import { rpcErrorsDict, rpcErrorsRe } from 'teleproto/errors';
import { isValidAccountName } from '../../../../config/index.js';
import { floodWait, GroupOperationError } from '../../../targets/infrastructure/telegram/group-errors.js';

const summaries = Object.freeze({
  login: 'Ошибка входа в Telegram.',
  connect: 'Ошибка подключения сохранённой сессии Telegram.',
  rpc: 'Ошибка запроса к Telegram API.',
  updates: 'Ошибка получения обновлений Telegram.',
});

const expectedOutcomes = new Set(['INVITE_REQUEST_SENT', 'USER_ALREADY_PARTICIPANT']);
const networkErrors = new Set(['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN']);
const parameterizedErrors = [...rpcErrorsRe.keys()];

export function knownMethod(method) {
  if (typeof method !== 'string') return false;
  const [namespace, name, extra] = method.split('.');
  if (!name || extra !== undefined || !Object.hasOwn(Api, namespace) || !Object.hasOwn(Api[namespace], name)) return false;
  const type = Api[namespace][name];
  return type?.classType === 'request' && type.className === method;
}

const journalReasons = new Set(['TIMEOUT', 'UNAVAILABLE', 'RPC_ERROR', 'FLOOD_WAIT', 'FLOOD_PREMIUM_WAIT', 'FLOOD_TEST_PHONE_WAIT']);

// The journal may contain records from older servers. Only expose known SDK
// codes, including parameterized codes whose variable was replaced with X.
export function safeJournalReason(reason) {
  if (typeof reason !== 'string' || !/^[A-Z0-9_]{1,100}$/.test(reason)) return 'RPC_ERROR';
  if (journalReasons.has(reason) || networkErrors.has(reason) || rpcErrorsDict.has(reason)) return reason;
  const sample = reason.replace(/_X/g, '_1');
  return sample !== reason && parameterizedErrors.some(pattern => pattern.test(sample)) ? reason : 'RPC_ERROR';
}

function diagnostics(error) {
  const name = error?.errorMessage;
  const context = {};
  const wait = floodWait(error);
  if (Number.isInteger(error?.code) && error.code >= 300 && error.code <= 599) context.rpcCode = error.code;
  if (wait?.retryAfterSeconds !== undefined) {
    context.reason = /^(FLOOD_(?:PREMIUM_|TEST_PHONE_)WAIT)_\d+$/.exec(name)?.[1] ?? 'FLOOD_WAIT';
    context.retryAfterSeconds = wait.retryAfterSeconds;
  } else if (typeof name === 'string' && rpcErrorsDict.has(name)) {
    context.reason = name;
  } else if (typeof name === 'string' && /^[A-Z0-9_]{1,100}$/.test(name) && parameterizedErrors.some(pattern => pattern.test(name))) {
    context.reason = name.replace(/_\d+/g, '_X');
  } else if (networkErrors.has(error?.code)) {
    context.reason = error.code;
  } else if (error?.name === 'TimeoutError') {
    context.reason = 'TIMEOUT';
  } else {
    context.reason = context.rpcCode ? 'RPC_ERROR' : 'UNAVAILABLE';
  }
  return context;
}

export function createTelegramErrorRecorder(pool) {
  const seen = new WeakSet();
  return async function recordError({ operation, error, method, userId, accountName, retryAt }) {
    if (!Object.hasOwn(summaries, operation) || expectedOutcomes.has(error?.errorMessage) ||
        error instanceof GroupOperationError || error?.name === 'AbortError') return;
    // Teleproto can report the same exception through both invoke() and onError().
    if (error && typeof error === 'object') {
      if (seen.has(error)) return;
      seen.add(error);
    }
    try {
      const context = diagnostics(error);
      if (knownMethod(method)) context.method = method;
      if (typeof userId === 'string' && /^[1-9]\d{0,18}$/.test(userId)) context.userId = userId;
      if (typeof retryAt === 'string' && retryAt.length === 24 && Number.isFinite(Date.parse(retryAt)) &&
          new Date(retryAt).toISOString() === retryAt) context.retryAt = retryAt;
      await pool.query(`
        INSERT INTO server_logs (level, event, message, context, account)
        VALUES ($1, $2, $3, $4::jsonb, $5)`, [
        context.retryAt || context.retryAfterSeconds !== undefined ? 'warn' : 'error',
        'telegram.' + operation, summaries[operation], JSON.stringify(context), isValidAccountName(accountName) ? accountName : null,
      ]);
    } catch {
      if (error && typeof error === 'object') seen.delete(error);
      logEvent('telegram.journal.failed');
    }
  };
}
