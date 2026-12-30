/** @import { AccountConnection, MonitorOptions, RuntimeEntry } from './types.ts' */
/** @import { SessionEntry } from '../modules/sessions/domain/session.ts' */
import { logEvent } from '../shared/logger.ts';
import { errorCode } from '../errors.js';
import { Logger, TelegramClient } from 'teleproto';
import { LogLevel } from 'teleproto/extensions/Logger';
import { telegramConfig, telegramRpc } from '../config/telegram.js';
import { createAccountUpdates } from '../modules/sessions/infrastructure/telegram/account-updates.js';
import { invalidSession, MonitorError, stoppingError } from './monitor-error.js';
import { createRequestScheduler } from './request-scheduler.js';
import { currentPriority } from './request-priority.ts';
import { ScheduledTelegramClient } from './scheduled-client.js';
import { identifySession, personalUserId } from '../modules/sessions/infrastructure/telegram/session-identity.js';
import { createSessionKeys, parseSession } from '../modules/sessions/infrastructure/telegram/session-keys.js';
import { createSessionRegistry } from '../modules/sessions/infrastructure/session-registry.ts';
import { createAccountAdapter } from './account.js';
import { probeSession } from '../modules/sessions/infrastructure/telegram/session-probe.ts';
import { SessionHealth } from '../modules/sessions/domain/session-health.ts';
import { supervisionConfig } from '../config/supervision.ts';

export { normalizeMessage } from '../modules/matches/infrastructure/telegram/incoming-messages.js';

/** @param {SessionEntry} entry @returns {asserts entry is RuntimeEntry} */
function requireClient(entry) {
  if (!(entry.client instanceof TelegramClient)) throw invalidSession();
}

/** @param {MonitorOptions} options */
export function createTelegramMonitor(options) {
  const { apiId, apiHash, recordError, acquireKey, unreadWaits, requestSchedule, onMembershipChange } = options;
  const requestsFor = requestSchedule && createRequestScheduler(unreadWaits, requestSchedule);
  const sessions = createSessionRegistry();
  const supervision = options.supervision ?? supervisionConfig();
  const { active, close, isStopping, connectedSessions, releaseInactive } = sessions;
  const { lockForConnection, withRemovalLock } = createSessionKeys(acquireKey, close);
  const updates = createAccountUpdates(options, { active, isStopping, close });

  /** @param {SessionEntry} entry @param {AccountConnection['isSaved']} isSaved */
  async function activate(entry, isSaved) {
    requireClient(entry);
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
      const userId = personalUserId(self);
      sessions.claimIdentity(entry, userId);
      const health = entry.health = new SessionHealth(supervision.staleMs);
      if (requestsFor) {
        const schedule = requestsFor(userId, entry.closed.signal, (method, error, retryAt) => {
          if (retryAt) {
            health.rpc.flood(method);
            health.wait(Date.parse(retryAt) - Date.now());
          }
          return recordError?.({ operation: 'rpc', accountName: name, userId, method, error, retryAt });
        });
        health.rpc.pacing = schedule.pacing;
        health.rpc.pressure = schedule.pressure;
        health.rpc.admission = schedule.admission;
        client.onSharedRead = () => health.rpc.sharedRead();
        client.onPageRead = (key, rows) => health.rpc.pageRead(key, rows);
        client.scheduleRequest = async (send, cancelled, method, check, priority) => {
          const result = await health.rpc.track(method, dispatch => schedule(dispatch, cancelled, method, check, priority),
            send, () => currentPriority(priority));
          health.request();
          return result;
        };
      }
      updates.start(entry);
      entry.verified.resolve(true);
      logEvent('telegram.connected', { accountName: name });
      return Object.freeze({ accountName: name, userId });
    } catch (error) {
      if (error instanceof MonitorError) throw error;
      throw new MonitorError('UNAVAILABLE', 'Could not activate the Telegram account.');
    }
  }

  /** @param {AccountConnection} account */
  async function connect({ name, session, isSaved }) {
    if (isStopping()) throw stoppingError();
    if (!apiId || !apiHash) throw new MonitorError('FAILED_PRECONDITION', 'Telegram API credentials are missing.');
    const { saved, keyId } = await parseSession(session);
    // A manual retry can arrive before the next probe discovers the offline transport.
    const previous = sessions.get(name);
    if (previous?.phase === 'active' && previous.keyId === keyId && !active(previous)) await close(previous);
    const Client = requestsFor ? ScheduledTelegramClient : TelegramClient;
    const createClient = () => {
      const client = new Client(saved, apiId, apiHash, {
        baseLogger: new Logger(LogLevel.NONE),
        connectionRetries: telegramConfig.connectionRetries,
        floodSleepThreshold: telegramRpc.floodSleepThreshold,
        entityCache: telegramConfig.entityCache,
      });
      saved.attach(client);
      return client;
    };
    return sessions.open(name, keyId, createClient, entry => activate(entry, isSaved));
  }

  function stop() {
    return sessions.stop(updates.drain);
  }

  /** @param {string} accountName @param {AbortSignal} [signal] */
  function targetAccount(accountName, signal) {
    const entry = sessions.get(accountName);
    function requireActive() {
      signal?.throwIfAborted();
      if (!active(entry)) {
        throw Object.assign(new MonitorError('UNAVAILABLE', 'The selected Telegram account is offline.'), { retryable: true });
      }
      return entry;
    }
    const current = requireActive();
    requireClient(current);
    return createAccountAdapter(current, { signal, requireActive, active, onMembershipChange });
  }

  /** @param {string} name */
  async function probe(name) {
    const entry = sessions.get(name);
    if (!entry || entry.closing) return /** @type {const} */ ('offline');
    requireClient(entry);
    const result = await probeSession(entry, supervision);
    if (result !== 'online' && sessions.get(name) === entry) await close(entry);
    return result;
  }

  /** @param {string} name @param {string} [userId] */
  function healthFor(name, userId) {
    const entry = sessions.get(name);
    return active(entry) && (!userId || entry.userId === userId) ? entry.health : undefined;
  }

  /** @param {string} name @param {string} userId @param {string} chatId */
  function requestCheck(name, userId, chatId) {
    const entry = sessions.get(name);
    if (!active(entry) || entry.userId !== userId || !entry.reader) return false;
    entry.health?.prioritize(chatId);
    entry.reader.wake();
    return true;
  }

  /** @param {string} name @param {string} userId */
  function conversationClient(name, userId) {
    const entry = sessions.get(name);
    if (!active(entry) || entry.userId !== userId) throw invalidSession();
    requireClient(entry);
    return entry.client;
  }

  return { conversationClient, requestCheck, connect, connectedSessions, releaseInactive, withRemovalLock, targetAccount, stop, probe, healthFor };
}

/** Keep successful accounts online when another saved session fails at startup.
 * @param {MonitorOptions & {accounts: AccountConnection[]}} options */
export async function startTelegram({ accounts, ...options }) {
  const monitor = createTelegramMonitor(options);
  const results = await Promise.allSettled(accounts.map(account => monitor.connect(account)));
  results.forEach((result, index) => {
    const account = accounts[index];
    if (account && result.status === 'rejected') {
      logEvent('telegram.skipped', { accountName: account.name, code: errorCode(result.reason) });
    }
  });
  if (accounts.length && results.every(result => result.status === 'rejected')) {
    await monitor.stop();
    throw new Error('No Telegram account connected. Check account sessions and connectivity.');
  }
  return monitor.stop;
}
