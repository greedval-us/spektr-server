import { rpcPeer } from '../../../../telegram/rpc-peer.ts';
import { recordAccessFailure } from '../../../../db/group-access.ts';
import { connectionTimeout, isTransportCode } from '../../../../telegram/read-failures.ts';
import { logEvent } from '../../../../shared/logger.ts';
import { Api } from 'teleproto';
import { rpcErrorsDict, rpcErrorsRe } from 'teleproto/errors';
import { isValidAccountName } from '../../../../config/index.js';
import { floodWait, GroupOperationError, rpcErrorName } from '../../../../telegram/group-errors.js';

/** @typedef {{chatId?: string, method?: string, stage?: string, reason: string, rpcCode?: number, retryAfterSeconds?: number, userId?: string, retryAt?: string}} JournalContext */

/** @param {unknown} value @param {string} name @returns {unknown} */
function field(value, name) {
  return value && (typeof value === 'object' || typeof value === 'function') ? Reflect.get(value, name) : undefined;
}

const summaries = Object.freeze({
  login: 'Ошибка входа в Telegram.',
  connect: 'Ошибка подключения сохранённой сессии Telegram.',
  rpc: 'Ошибка запроса к Telegram API.',
  updates: 'Ошибка получения обновлений Telegram.',
});

const expectedOutcomes = new Set(['INVITE_REQUEST_SENT', 'USER_ALREADY_PARTICIPANT']);
const parameterizedErrors = [...rpcErrorsRe.keys()];

/** @param {unknown} method @returns {method is string} */
export function knownMethod(method) {
  if (typeof method !== 'string') return false;
  const [namespace, name, extra] = method.split('.');
  if (!namespace || !name || extra !== undefined || !Object.hasOwn(Api, namespace)) return false;
  const group = field(Api, namespace);
  if (!group || typeof group !== 'object' || !Object.hasOwn(group, name)) return false;
  const type = field(group, name);
  return field(type, 'classType') === 'request' && field(type, 'className') === method;
}

const journalReasons = new Set(['TIMEOUT', 'UNAVAILABLE', 'RPC_ERROR', 'FLOOD_WAIT', 'FLOOD_PREMIUM_WAIT', 'FLOOD_TEST_PHONE_WAIT']);

// The journal may contain records from older servers. Only expose known SDK
// codes, including parameterized codes whose variable was replaced with X.
/** @param {unknown} reason */
export function safeJournalReason(reason) {
  if (typeof reason !== 'string' || !/^[A-Z0-9_]{1,100}$/.test(reason)) return 'RPC_ERROR';
  if (journalReasons.has(reason) || isTransportCode(reason) || rpcErrorsDict.has(reason)) return reason;
  const sample = reason.replace(/_X/g, '_1');
  return sample !== reason && parameterizedErrors.some(pattern => pattern.test(sample)) ? reason : 'RPC_ERROR';
}

/** @param {unknown} error */
function diagnostics(error) {
  const name = rpcErrorName(error);
  const code = field(error, 'code') ?? field(field(error, 'cause'), 'code');
  /** @type {JournalContext} */
  const context = { reason: 'UNAVAILABLE' };
  const wait = floodWait(error);
  if (typeof code === 'number' && Number.isInteger(code) && code >= 300 && code <= 599) context.rpcCode = code;
  if (wait?.retryAfterSeconds !== undefined) {
    context.reason = /^(FLOOD_(?:PREMIUM_|TEST_PHONE_)WAIT)_\d+$/.exec(name)?.[1] ?? 'FLOOD_WAIT';
    context.retryAfterSeconds = wait.retryAfterSeconds;
  } else if (rpcErrorsDict.has(name)) {
    context.reason = name;
  } else if (/^[A-Z0-9_]{1,100}$/.test(name) && parameterizedErrors.some(pattern => pattern.test(name))) {
    context.reason = name.replace(/_\d+/g, '_X');
  } else if (isTransportCode(code)) {
    context.reason = code;
  } else if (connectionTimeout(error)) {
    context.reason = 'TIMEOUT';
  } else {
    context.reason = context.rpcCode ? 'RPC_ERROR' : 'UNAVAILABLE';
  }
  return context;
}

/** @param {import('pg').Pool} pool
 * @param {(account: string, userId: string) => void} [notify]
 * @returns {import('../../ports/telegram-journal.ts').RecordTelegramError} */
export function createTelegramErrorRecorder(pool, notify) {
  const seen = new WeakSet();
  return async function recordError({ operation, error, stage, method, userId, accountName, retryAt }) {
    if (!Object.hasOwn(summaries, operation) || expectedOutcomes.has(rpcErrorName(error)) ||
        error instanceof GroupOperationError || field(error, 'name') === 'AbortError') return;
    // Teleproto can report the same exception through both invoke() and onError().
    if (error && typeof error === 'object') {
      if (seen.has(error)) return;
      seen.add(error);
    }
    try {
      const context = diagnostics(error);
      const peer = operation === 'rpc' ? rpcPeer(error) : undefined;
      if (peer) Object.assign(context, peer);
      if (operation === 'connect' && (stage === 'transport' || stage === 'identity')) context.stage = stage;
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
      if (peer && context.userId && accountName && isValidAccountName(accountName) &&
          await recordAccessFailure(pool, accountName, context.userId, peer.chatId, context.reason)) {
        notify?.(accountName, context.userId);
      }
    } catch {
      if (error && typeof error === 'object') seen.delete(error);
      logEvent('telegram.journal.failed');
    }
  };
}
