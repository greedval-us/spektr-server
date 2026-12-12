import { logEvent } from '../shared/logger.ts';
import { Logger, TelegramClient } from 'teleproto';
import { telegramConfig, telegramRpc } from '../config/telegram.js';
import { createAccountUpdates } from '../modules/sessions/infrastructure/telegram/account-updates.js';
import { invalidSession, MonitorError, stoppingError } from './monitor-error.js';
import { createRequestScheduler } from './request-scheduler.js';
import { ScheduledTelegramClient } from './scheduled-client.js';
import { identifySession, personalUserId } from '../modules/sessions/infrastructure/telegram/session-identity.js';
import { createSessionKeys, parseSession } from '../modules/sessions/infrastructure/telegram/session-keys.js';
import { createSessionRegistry } from '../modules/sessions/infrastructure/session-registry.ts';
import { createTargetAccount } from '../modules/targets/infrastructure/telegram/target-account.js';

export { normalizeMessage } from '../modules/matches/infrastructure/telegram/incoming-messages.js';

export function createTelegramMonitor(options) {
  const { apiId, apiHash, recordError, acquireKey, unreadWaits, requestSchedule, onMembershipChange } = options;
  const requestsFor = requestSchedule && createRequestScheduler(unreadWaits, requestSchedule);
  const sessions = createSessionRegistry();
  const { active, close, isStopping, connectedSessions, releaseInactive } = sessions;
  const { lockForConnection, withRemovalLock } = createSessionKeys(acquireKey, close);
  const updates = createAccountUpdates(options, { active, isStopping, close });

  function createClient(saved) {
    const Client = requestsFor ? ScheduledTelegramClient : TelegramClient;
    return new Client(saved, apiId, apiHash, {
      baseLogger: new Logger('none'),
      connectionRetries: telegramConfig.connectionRetries,
      floodSleepThreshold: telegramRpc.floodSleepThreshold,
    });
  }

  async function activate(entry, isSaved) {
    const { client, name } = entry;
    try {
      await lockForConnection(entry, isSaved);
      if (isStopping() || entry.closing) throw stoppingError();
      updates.listen(entry);
      const self = await identifySession(entry, { isStopping, recordError });
      if (isStopping() || entry.closing) throw stoppingError();
      if (client.updates.authorizationError) {
        await recordError?.({ operation: 'connect', accountName: name, error: client.updates.authorizationError });
        throw invalidSession();
      }
      sessions.claimIdentity(entry, personalUserId(self));
      if (requestsFor) {
        const { userId } = entry;
        client.scheduleRequest = requestsFor(userId, entry.closed.signal, (method, error, retryAt) =>
          recordError?.({ operation: 'rpc', accountName: name, userId, method, error, retryAt }));
      }
      updates.start(entry);
      entry.verified.resolve(true);
      logEvent('telegram.connected', { accountName: name });
      return Object.freeze({ accountName: name, userId: entry.userId });
    } catch (error) {
      if (error instanceof MonitorError) throw error;
      throw new MonitorError('UNAVAILABLE', 'Could not activate the Telegram account.');
    }
  }

  async function connect({ name, session, isSaved }) {
    if (isStopping()) throw stoppingError();
    if (!apiId || !apiHash) throw new MonitorError('FAILED_PRECONDITION', 'Telegram API credentials are missing.');
    const { saved, keyId } = await parseSession(session);
    return sessions.open(name, keyId, () => createClient(saved), entry => activate(entry, isSaved));
  }

  function stop() {
    return sessions.stop(updates.drain);
  }

  function targetAccount(accountName, signal) {
    const entry = sessions.get(accountName);
    function requireActive() {
      signal?.throwIfAborted();
      if (!active(entry)) {
        throw Object.assign(new MonitorError('UNAVAILABLE', 'The selected Telegram account is offline.'), { retryable: true });
      }
    }
    requireActive();
    return createTargetAccount(entry, { signal, requireActive, active, onMembershipChange });
  }

  return { connect, connectedSessions, releaseInactive, withRemovalLock, targetAccount, stop };
}

/** Keep successful accounts online when another saved session fails at startup. */
export async function startTelegram({ accounts, ...options }) {
  const monitor = createTelegramMonitor(options);
  const results = await Promise.allSettled(accounts.map(account => monitor.connect(account)));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      logEvent('telegram.skipped', { accountName: accounts[index].name, code: result.reason?.code });
    }
  });
  if (accounts.length && results.every(result => result.status === 'rejected')) {
    await monitor.stop();
    throw new Error('No Telegram account connected. Check account sessions and connectivity.');
  }
  return monitor.stop;
}
