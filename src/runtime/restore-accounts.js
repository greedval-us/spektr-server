import { errorCode } from '../errors.js';
import { logEvent } from '../shared/logger.ts';

/** @param {string[]} accounts
 * @param {Pick<ReturnType<typeof import('../modules/sessions/index.ts').createSessionService>, 'connect'>} sessions
 * @param {AbortSignal} signal
 * @param {number} concurrency */
export async function restoreAccounts(accounts, sessions, signal, concurrency) {
  const remaining = accounts.values();
  async function worker() {
    for (const accountName of remaining) {
      if (signal.aborted) return;
      try {
        await sessions.connect({ accountName });
      } catch (error) {
        if (!signal.aborted) logEvent('session.restore.failed', { accountName, code: errorCode(error) });
      }
    }
  }
  // Bound simultaneous MTProto handshakes while the API already accepts requests.
  await Promise.all(Array.from({ length: Math.min(concurrency, accounts.length) }, worker));
}
