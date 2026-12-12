import { Api } from 'teleproto';
import { invalidSession, MonitorError, stoppingError } from '../../../../telegram/monitor-error.js';

const authorizationErrors = new Set([
  'AUTH_KEY_INVALID', 'AUTH_KEY_UNREGISTERED', 'AUTH_KEY_DUPLICATED',
  'SESSION_EXPIRED', 'SESSION_REVOKED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN',
]);

export function identifySession(entry, { isStopping, recordError }) {
  async function identify() {
    try {
      await entry.client.connect();
      if (isStopping() || entry.closing) throw stoppingError();
      return await entry.client.getMe();
    } catch (error) {
      if (!isStopping() && !entry.closing) await recordError?.({ operation: 'connect', accountName: entry.name, error });
      if (error?.code === 401 || authorizationErrors.has(error?.errorMessage)) throw invalidSession();
      throw new MonitorError('UNAVAILABLE', 'Could not reach Telegram to verify this account.');
    }
  }

  return Promise.race([identify(), entry.cancel.promise]);
}

export function personalUserId(self) {
  if (!(self instanceof Api.User) || self.bot || !(self.id > 0n)) throw invalidSession();
  return String(self.id);
}
