// @ts-check
/** @import { LoginRequest, Credentials } from '../../ports/accounts.ts' */
/** @import { RecordTelegramError } from '../../ports/telegram-journal.ts' */
import { logEvent } from '../../../../shared/logger.ts';
import { isPhoneNumber } from '../../../../contracts/telegram.js';
import { telegramConfig } from '../../../../config/telegram.js';
import { loginFailure } from './login-errors.js';
import { authorizeTelegram } from './authorize.js';
import { LoginWaitStore } from './login-waits.js';

/** @param {number} seconds */
function waitError(seconds) {
  return Object.assign(loginFailure('RESOURCE_EXHAUSTED'), { retryAfterSeconds: seconds });
}

/**
 * @param {import('pg').Pool} pool
 * @param {{ directory: string, recordError?: RecordTelegramError, waits?: LoginWaitStore, authorize?: typeof authorizeTelegram }} options
 */
export function createGuardedLogin(pool, { directory, recordError, waits = new LoginWaitStore(pool, directory),
  authorize = authorizeTelegram }) {
  /** @param {LoginRequest & Credentials} options */
  return async function login(options) {
    const phone = typeof options.phoneNumber === 'string' ? options.phoneNumber.replace(/[()\s-]/g, '') : '';
    if (!isPhoneNumber(phone)) {
      throw loginFailure('INVALID_ARGUMENT');
    }
    const timeout = AbortSignal.timeout(telegramConfig.loginTimeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const key = await waits.keyFor(phone);
    const deadline = await waits.fallbackDeadline(key);
    const remaining = Math.ceil((deadline - Date.now()) / 1000);
    if (remaining > 0) {
      await waits.saveWait(key, remaining).catch(() => {});
      throw waitError(remaining);
    }
    // A short claim spans the interactive challenge without holding a pool connection.
    // Allow the client time to destroy its transport after the login deadline.
    const leaseSeconds = Math.ceil(telegramConfig.loginTimeoutMs / 1000) + telegramConfig.loginLeaseGraceSeconds;
    const { attempt, wait } = await waits.claim(key, leaseSeconds);
    if (!attempt) {
      if (wait > 0) throw waitError(wait);
      throw Object.assign(new Error('Вход для этого номера уже выполняется. Повторите попытку после его завершения.'), { code: 'ABORTED' });
    }
    let postponed = false;
    /** @param {number} seconds */
    async function onWait(seconds) {
      postponed = true;
      try { return await waits.saveWait(key, seconds); }
      catch {
        logEvent('login.wait.database.failed');
        return waits.keepWait(key, seconds);
      }
    }
    try {
      // Recheck under the lease in case its previous holder had to fall back to the volume.
      const latest = await waits.fallbackDeadline(key);
      if (latest > Date.now()) {
        const seconds = Math.max(1, Math.ceil((latest - Date.now()) / 1000));
        await onWait(seconds);
        throw waitError(seconds);
      }
      if (latest) await waits.clearFallback(key);
      return await authorize({ ...options, phoneNumber: phone, signal, recordError, onWait });
    } finally {
      if (!postponed) await waits.release(key, attempt);
    }
  };
}
