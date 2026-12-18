// @ts-check
/** @import { RuntimeEntry } from '../../../../telegram/types.ts' */
/** @import { RecordTelegramError } from '../../ports/telegram-journal.ts' */
import { Api } from 'teleproto';
import { telegramConfig } from '../../../../config/telegram.js';
import { isPositiveId } from '../../../../validation.js';
import { floodWait, rpcErrorName } from '../../../../telegram/group-errors.js';
import { effectiveFloodWaitSeconds } from '../../../../telegram/flood-wait.js';
import { invalidSession, MonitorError, stoppingError } from '../../../../telegram/monitor-error.js';

const authorizationErrors = new Set([
  'AUTH_KEY_INVALID', 'AUTH_KEY_UNREGISTERED', 'AUTH_KEY_DUPLICATED',
  'SESSION_EXPIRED', 'SESSION_REVOKED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN',
]);

/** @param {unknown} error */
export function authorizationLost(error) {
  return Boolean(error && typeof error === 'object' && (('code' in error && error.code === 401) ||
    authorizationErrors.has(rpcErrorName(error))));
}

/** @param {RuntimeEntry} entry @param {{isStopping():boolean, recordError?: RecordTelegramError | undefined, timeoutMs?: number}} options */
export function identifySession(entry, { isStopping, recordError, timeoutMs = telegramConfig.identityTimeoutMs }) {
  let expired = false;
  /** @type {'transport' | 'identity'} */
  let stage = 'transport';
  async function identify() {
    try {
      await entry.client.connect();
      if (expired || isStopping() || entry.closing) throw stoppingError();
      stage = 'identity';
      return await entry.client.getMe();
    } catch (error) {
      if (!expired && !isStopping() && !entry.closing) await recordError?.({ operation: 'connect', accountName: entry.name, stage, error });
      if (authorizationLost(error)) {
        throw invalidSession();
      }
      const wait = floodWait(error);
      const failure = new MonitorError('UNAVAILABLE', 'Could not reach Telegram to verify this account.');
      if (wait) throw Object.assign(failure, { retryAfterSeconds: effectiveFloodWaitSeconds(wait) });
      throw failure;
    }
  }

  // Activation failure lets the registry destroy the transport and release its key.
  /** @type {PromiseWithResolvers<never>} */
  const deadline = Promise.withResolvers();
  const timer = setTimeout(() => {
    expired = true;
    const error = new DOMException('Telegram verification deadline', 'TimeoutError');
    // Diagnostics must not extend the connection deadline.
    void recordError?.({ operation: 'connect', accountName: entry.name, stage, error }).catch(() => {});
    deadline.reject(new MonitorError('UNAVAILABLE', 'Telegram identity verification timed out.'));
  }, timeoutMs);
  return Promise.race([identify(), entry.cancel.promise, deadline.promise]).finally(() => clearTimeout(timer));
}

/** @param {unknown} self */
export function personalUserId(self) {
  if (!(self instanceof Api.User) || self.bot) throw invalidSession();
  const userId = String(self.id);
  if (!isPositiveId(userId)) throw invalidSession();
  return userId;
}
