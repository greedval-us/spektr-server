import { createHash } from 'node:crypto';
import { Api, Logger, TelegramClient, utils } from 'teleproto';
import { NewMessage, Raw } from 'teleproto/events';
import { StringSession } from 'teleproto/sessions';
import { targetRpc, telegramConfig, telegramRpc, unreadSchedule } from '../config/telegram.js';
import { createMessageHandler } from './incoming-messages.js';
import { createDialogCleanup } from './cleanup.js';
import { leaveGroup } from './leave-group.js';
import { readMembershipDetails } from './membership-details.js';
import { listenForMembershipChanges } from './membership-updates.js';
import { createTargetMembership, readDialogMemberships } from './targets.js';
import { createUnreadHistory } from './unread-history.js';
import { createDiscussionUpdates } from './discussion-updates.js';
import { startUnreadReader } from './unread-reader.js';
import { createRequestScheduler } from './request-scheduler.js';

export { normalizeMessage } from './incoming-messages.js';

class MonitorError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function stoppingError() {
  return new MonitorError('UNAVAILABLE', 'The Telegram monitor is stopping.');
}

function invalidSession() {
  return new MonitorError('FAILED_PRECONDITION', 'A valid authorized personal Telegram session is required.');
}

const authorizationErrors = new Set([
  'AUTH_KEY_INVALID', 'AUTH_KEY_UNREGISTERED', 'AUTH_KEY_DUPLICATED',
  'SESSION_EXPIRED', 'SESSION_REVOKED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN',
]);

async function parseSession(session) {
  try {
    const saved = new StringSession(session.trim());
    await saved.load();
    const key = saved.authKey?.getKey();
    if (key?.length !== 256 || !saved.dcId || !saved.serverAddress || !saved.port) throw invalidSession();
    return { saved, keyId: createHash('sha256').update(key).digest('hex') };
  } catch {
    throw invalidSession();
  }
}

class ScheduledTelegramClient extends TelegramClient {
  async invoke(request, dcId, options) {
    if (!this.scheduleRequest) return super.invoke(request, dcId, options);
    // Entity resolution can itself use invoke. Resolve before taking the
    // account's slot so an inner request cannot wait for its own caller.
    await request.resolve(this, utils);
    return this.scheduleRequest(signal => super.invoke(request, dcId, {
      ...options, ...telegramRpc, signal, timeout: options?.timeout ?? telegramRpc.timeout,
    }), options?.signal, request.className);
  }
}

export function createTelegramMonitor({ apiId, apiHash, onMessage, unreadWaits, discussionStore, recordError, acquireKey,
  shouldRead = () => true, canReadChat = () => true, requestSchedule, unreadTiming = unreadSchedule, onMembershipChange }) {
  const entries = new Map();
  const requestsFor = requestSchedule && createRequestScheduler(unreadWaits, requestSchedule);
  let stopping = false;
  let stopped;
  const messages = createMessageHandler({ onMessage, shouldRead, isStopping: () => stopping });

  function close(entry) {
    if (entry.closing) return entry.closing;
    entry.closed.abort(stoppingError());
    entry.verified.resolve(false);
    entry.cancel.resolve();
    entry.closing = Promise.allSettled([entry.reader?.stop(), Promise.resolve().then(() => entry.client.destroy())])
      .then(async results => {
        const unlock = await entry.keyLock?.catch(() => null);
        await unlock?.();
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      }).finally(() => entries.delete(entry.name));
    return entry.closing;
  }

  async function identify(entry) {
    try {
      await entry.client.connect();
      if (stopping || entry.closing) throw stoppingError();
      return await entry.client.getMe();
    } catch (error) {
      if (!stopping && !entry.closing) await recordError?.({ operation: 'connect', accountName: entry.name, error });
      if (error?.code === 401 || authorizationErrors.has(error?.errorMessage)) throw invalidSession();
      throw new MonitorError('UNAVAILABLE', 'Could not reach Telegram to verify this account.');
    }
  }

  function listenForUpdates(entry) {
    const { client, name } = entry;
    const label = JSON.stringify(name);
    client.onError = async error => {
      if (!entry.userId || stopping || entry.closing) return;
      await recordError?.({ operation: 'updates', accountName: name, userId: entry.userId, error: client.updates.authorizationError ?? error });
      if (client.updates.authorizationError) {
        console.warn(`Telegram account ${label} lost authorization. Refresh its saved session.`);
        await close(entry).catch(() => console.warn(`Failed to close Telegram account ${label}.`));
      } else {
        console.warn(`Telegram client error for account ${label}.`);
      }
    };
    client.addEventHandler(event => messages.receive(entry, event), new NewMessage({}));
    if (discussionStore) {
      entry.discussions = createDiscussionUpdates();
      client.addEventHandler(update => {
        if (shouldRead() && entry.discussions.postUpdated(update.message)) entry.reader?.wake();
      }, new Raw({ types: [Api.UpdateEditChannelMessage] }));
    }
  }

  async function prepareSession(entry, isSaved) {
    if (acquireKey) {
      entry.keyLock = acquireKey(entry.keyId, () => {
        console.warn('Потеряна блокировка ключа Telegram в PostgreSQL. Сессия отключается.');
        close(entry).catch(() => console.warn('Не удалось закрыть сессию Telegram.'));
      });
      // Another server can claim a newly published file before this process.
      // Keep the file so that it can reconnect after the current owner exits.
      if (!await entry.keyLock) throw new MonitorError('ABORTED', 'Another server is using this Telegram key.');
    }
    if (isSaved && !await isSaved()) throw new MonitorError('ABORTED', 'The saved Telegram session changed.');
    if (stopping || entry.closing) throw stoppingError();
    listenForUpdates(entry);
    return Promise.race([identify(entry), entry.cancel.promise]);
  }

  function claimIdentity(entry, self) {
    if (!(self instanceof Api.User) || self.bot || !(self.id > 0n)) throw invalidSession();
    const userId = String(self.id);
    if (Array.from(entries.values()).some(other => !other.closing && other.userId === userId)) {
      throw new MonitorError('ALREADY_EXISTS', 'Duplicate Telegram user already connected under another account.');
    }
    entry.userId = userId;
  }

  function startAccountServices(entry) {
    const { client, name, userId } = entry;
    if (onMembershipChange) {
      listenForMembershipChanges(client, userId, () => {
        if (active(entry)) onMembershipChange({ accountName: name, userId });
      });
    }
    if (requestsFor) {
      client.scheduleRequest = requestsFor(userId, entry.closed.signal, (method, error, retryAt) =>
        recordError?.({ operation: 'rpc', accountName: name, userId, method, error, retryAt }));
    }
    if (unreadWaits) {
      entry.reader = startUnreadReader({
        userId, waits: unreadWaits, scan: createUnreadHistory(client, { userId, discussionStore,
          canReadChat: chatId => canReadChat(name, userId, chatId),
          getHintedPosts: entry.discussions?.hintedPosts, rememberRestrictedThread: entry.discussions?.rememberThread }),
        isActive: () => active(entry) && shouldRead(),
        processMessage: (message, discussion) => messages.processMessage(entry, message, discussion),
        schedule: requestsFor ? { ...unreadTiming, requestGapMs: 0 } : unreadTiming,
      });
    }
  }

  async function activate(entry, isSaved) {
    const { client, name } = entry;
    const label = JSON.stringify(name);
    try {
      const self = await prepareSession(entry, isSaved);
      if (stopping || entry.closing) throw stoppingError();
      if (client.updates.authorizationError) {
        await recordError?.({ operation: 'connect', accountName: name, error: client.updates.authorizationError });
        throw invalidSession();
      }
      claimIdentity(entry, self);
      startAccountServices(entry);
      entry.verified.resolve(true);
      console.info(`Telegram account ${label} connected.`);
      return Object.freeze({ accountName: name, userId: entry.userId });
    } catch (error) {
      await close(entry).catch(() => console.warn(`Failed to close Telegram account ${label}.`));
      if (error instanceof MonitorError) throw error;
      throw new MonitorError('UNAVAILABLE', 'Could not activate the Telegram account.');
    }
  }

  async function connect({ name, session, isSaved }) {
    if (stopping) throw stoppingError();
    if (!apiId || !apiHash) throw new MonitorError('FAILED_PRECONDITION', 'Telegram API credentials are missing.');
    const { saved, keyId } = await parseSession(session);
    if (stopping) throw stoppingError();

    const previous = entries.get(name) ?? Array.from(entries.values()).find(entry => entry.keyId === keyId);
    if (previous) {
      if (previous.closing || previous.client.updates.authorizationError) {
        await close(previous).catch(() => console.warn(`Failed to close Telegram account ${JSON.stringify(previous.name)}.`));
        return connect({ name, session, isSaved });
      }
      if (previous.name === name && previous.keyId === keyId) return previous.ready;
      throw new MonitorError('ALREADY_EXISTS', 'A different connection already uses this account name or session key.');
    }
    const Client = requestsFor ? ScheduledTelegramClient : TelegramClient;
    const client = new Client(saved, apiId, apiHash, {
      baseLogger: new Logger('none'),
      connectionRetries: telegramConfig.connectionRetries,
      floodSleepThreshold: telegramRpc.floodSleepThreshold,
    });
    const entry = { name, keyId, client, verified: Promise.withResolvers(), cancel: Promise.withResolvers(),
      closed: new AbortController() };
    entries.set(name, entry);
    entry.ready = activate(entry, isSaved);
    return entry.ready;
  }

  async function shutdown() {
    const current = Array.from(entries.values());
    const results = await Promise.allSettled(current.map(close));
    await Promise.allSettled(current.map(entry => entry.ready));
    await messages.drain();
    if (results.some(result => result.status === 'rejected')) {
      throw new Error('Failed to close one or more Telegram accounts.');
    }
  }

  function stop() {
    stopping = true;
    return stopped ??= shutdown();
  }

  function active(entry) {
    return !stopping && entry?.userId && entries.get(entry.name) === entry &&
      !entry.closing && entry.client.connected && !entry.client.updates.authorizationError;
  }

  function connectedSessions() {
    return Array.from(entries.values()).filter(active).map(({ name, userId }) => ({ accountName: name, userId }));
  }

  async function releaseInactive(accountName) {
    if (stopping) throw stoppingError();
    const entry = entries.get(accountName);
    if (active(entry) || (entry && !entry.userId && !entry.closing)) {
      throw new MonitorError('FAILED_PRECONDITION', 'The session is connecting or connected.');
    }
    // An offline transport can reconnect by itself until its client is destroyed.
    if (entry) await close(entry);
  }

  async function withRemovalLock(session, operation) {
    if (!acquireKey) return operation(() => {});
    let keyId;
    try {
      ({ keyId } = await parseSession(session));
    } catch (error) {
      if (!(error instanceof MonitorError) || error.code !== 'FAILED_PRECONDITION') throw error;
      // A corrupt file cannot open a transport. Serialize its concurrent removal as well.
      keyId = 'invalid:' + createHash('sha256').update(session).digest('hex');
    }
    let lost = false;
    const release = await acquireKey(keyId, () => { lost = true; });
    if (!release) throw new MonitorError('ABORTED', 'The Telegram session key is already in use.');
    try {
      return await operation(() => {
        if (lost) throw new MonitorError('ABORTED', 'Lost ownership of the Telegram session.');
      });
    } finally {
      await release();
    }
  }

  function targetAccount(accountName, signal) {
    const entry = entries.get(accountName);
    function requireActive() {
      signal?.throwIfAborted();
      if (!active(entry)) {
        throw Object.assign(new MonitorError('UNAVAILABLE', 'The selected Telegram account is offline.'), { retryable: true });
      }
    }
    requireActive();
    function invoke(request) {
      requireActive();
      return entry.client.invoke(request, undefined, signal ? { ...targetRpc, signal } : targetRpc);
    }
    const membership = createTargetMembership(invoke);
    return { userId: entry.userId, inspect: membership.inspect,
      wakeReader() { if (active(entry)) entry.reader?.wake(); },
      async join(target, beforeJoin) {
        const result = await membership.join(target, beforeJoin);
        if (result.status === 'joined' && active(entry)) {
          entry.reader?.wake();
          onMembershipChange?.({ accountName, userId: entry.userId });
        }
        return result;
      },
      cleanup: createDialogCleanup(entry.client, requireActive),
      leaveGroup: (chatId, beforeLeave) => leaveGroup(entry.client, requireActive, invoke, chatId, beforeLeave),
      getMembershipDetails: chatId => readMembershipDetails(entry.client, invoke, chatId),
      listMemberships: () => readDialogMemberships(entry.client, requireActive) };
  }
  return { connect, connectedSessions, releaseInactive, withRemovalLock, targetAccount, stop };
}

/** Keep successful accounts online when another saved session fails at startup. */
export async function startTelegram({ accounts, ...options }) {
  const monitor = createTelegramMonitor(options);
  const results = await Promise.allSettled(accounts.map(account => monitor.connect(account)));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.warn(`Telegram account ${JSON.stringify(accounts[index].name)} skipped. ${result.reason.message}`);
    }
  });
  if (accounts.length && results.every(result => result.status === 'rejected')) {
    await monitor.stop();
    throw new Error('No Telegram account connected. Check account sessions and connectivity.');
  }
  return monitor.stop;
}
