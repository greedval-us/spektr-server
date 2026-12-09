import { createHash } from 'node:crypto';
import { Api, Logger, TelegramClient, utils } from 'teleproto';
import { NewMessage, Raw } from 'teleproto/events';
import { StringSession } from 'teleproto/sessions';
import { telegramConfig } from '../config/telegram.js';
import { captureMessageDetails } from './message-dto.js';
import { createDialogCleanup } from './cleanup.js';
import { leaveGroup } from './leave-group.js';
import { readMembershipDetails } from './membership-details.js';
import { createTargetMembership, dialogMembership, readDialogMemberships } from './targets.js';
import { createUnreadHistory } from './unread-history.js';
import { createDiscussionUpdates } from './discussion-updates.js';
import { startUnreadReader } from './unread-reader.js';

export function normalizeMessage(account, message) {
  if (!(message instanceof Api.Message)) return null;
  const { peerId, fromId } = message;
  if (!(peerId instanceof Api.PeerChat || peerId instanceof Api.PeerChannel)) return null;

  const userId = fromId instanceof Api.PeerUser ? fromId.userId : null;
  const chatId = utils.getPeerId(peerId);
  const senderId = userId > 0n ? String(userId) : null;
  return {
    account,
    chatId,
    messageId: String(message.id),
    senderId,
    text: message.message ?? '',
    sentAt: new Date(message.date * 1000),
    details: captureMessageDetails(message, chatId, senderId),
  };
}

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

export function createTelegramMonitor({ apiId, apiHash, onMessage, unreadWaits, discussionStore, shouldRead = () => true }) {
  const entries = new Map();
  const pending = new Set();
  let stopping = false;
  let stopped;

  function processMessage(entry, message, discussion) {
    const chat = message.chat;
    if (!discussion && chat && !dialogMembership(chat)) return;
    if (!discussion && chat instanceof Api.Channel && !chat.min && chat.date > message.date) return;
    const normalized = normalizeMessage(entry.name, message);
    if (!normalized) return;
    if (discussion) {
      if (normalized.chatId !== discussion.discussionChatId) return;
      entry.discussions?.rememberThread(discussion);
      const postUrl = `https://t.me/c/${discussion.channelId.slice('-100'.length)}/${discussion.postId}`;
      normalized.details.discussion = { ...discussion, postUrl, commentUrl: `${postUrl}?comment=${message.id}` };
    }
    normalized.details.sessionUserId = entry.userId;
    return onMessage(normalized);
  }

  async function receive(entry, { message }) {
    if (stopping || entry.closing) return;
    let work;
    try {
      if (!(message instanceof Api.Message) ||
          !(message.peerId instanceof Api.PeerChat || message.peerId instanceof Api.PeerChannel)) return;
      work = entry.verified.promise.then(accepted => {
        if (accepted) {
          entry.reader?.wake();
          const origin = shouldRead() && message.chat && dialogMembership(message.chat)
            ? entry.discussions?.liveOrigin(message) : undefined;
          return processMessage(entry, message, origin);
        }
      });
      pending.add(work);
      await work;
    } catch {
      console.error(`Telegram message processing failed for account ${JSON.stringify(entry.name)}.`);
    } finally {
      pending.delete(work);
    }
  }

  function close(entry) {
    if (entry.closing) return entry.closing;
    entry.verified.resolve(false);
    entry.cancel.resolve();
    entry.closing = Promise.all([entry.reader?.stop(), Promise.resolve().then(() => entry.client.destroy())]).finally(() => {
      entries.delete(entry.name);
    });
    return entry.closing;
  }

  async function identify(entry) {
    try {
      await entry.client.connect();
      if (stopping || entry.closing) throw stoppingError();
      return await entry.client.getMe();
    } catch (error) {
      if (error?.code === 401 || authorizationErrors.has(error?.errorMessage)) throw invalidSession();
      throw new MonitorError('UNAVAILABLE', 'Could not reach Telegram to verify this account.');
    }
  }

  async function activate(entry) {
    const { client, name } = entry;
    const label = JSON.stringify(name);
    client.onError = async () => {
      if (!entry.userId || stopping || entry.closing) return;
      if (client.updates.authorizationError) {
        console.warn(`Telegram account ${label} lost authorization. Refresh its saved session.`);
        await close(entry).catch(() => console.warn(`Failed to close Telegram account ${label}.`));
      } else {
        console.warn(`Telegram client error for account ${label}.`);
      }
    };
    try {
      client.addEventHandler(event => receive(entry, event), new NewMessage({}));
      if (discussionStore) {
        entry.discussions = createDiscussionUpdates();
        client.addEventHandler(update => {
          if (shouldRead() && entry.discussions.postUpdated(update.message)) entry.reader?.wake();
        }, new Raw({ types: [Api.UpdateEditChannelMessage] }));
      }
      const self = await Promise.race([identify(entry), entry.cancel.promise]);
      if (stopping) throw stoppingError();
      if (!(self instanceof Api.User) || self.bot || !(self.id > 0n) || client.updates.authorizationError) throw invalidSession();
      const userId = String(self.id);
      if (Array.from(entries.values()).some(other => !other.closing && other.userId === userId)) {
        throw new MonitorError('ALREADY_EXISTS', 'Duplicate Telegram user already connected under another account.');
      }
      entry.userId = userId;
      if (unreadWaits) {
        entry.reader = startUnreadReader({
          userId, waits: unreadWaits, scan: createUnreadHistory(client, { userId, discussionStore,
            getHintedPosts: entry.discussions?.hintedPosts }),
          isActive: () => active(entry) && shouldRead(),
          processMessage: (message, discussion) => processMessage(entry, message, discussion),
        });
      }
      entry.verified.resolve(true);
      console.info(`Telegram account ${label} connected.`);
      return Object.freeze({ accountName: name, userId });
    } catch (error) {
      await close(entry).catch(() => console.warn(`Failed to close Telegram account ${label}.`));
      if (error instanceof MonitorError) throw error;
      throw new MonitorError('UNAVAILABLE', 'Could not activate the Telegram account.');
    }
  }

  async function connect({ name, session }) {
    if (stopping) throw stoppingError();
    if (!apiId || !apiHash) throw new MonitorError('FAILED_PRECONDITION', 'Telegram API credentials are missing.');
    const { saved, keyId } = await parseSession(session);
    if (stopping) throw stoppingError();

    const previous = entries.get(name) ?? Array.from(entries.values()).find(entry => entry.keyId === keyId);
    if (previous) {
      if (previous.closing || previous.client.updates.authorizationError) {
        await close(previous).catch(() => console.warn(`Failed to close Telegram account ${JSON.stringify(previous.name)}.`));
        return connect({ name, session });
      }
      if (previous.name === name && previous.keyId === keyId) return previous.ready;
      throw new MonitorError('ALREADY_EXISTS', 'A different connection already uses this account name or session key.');
    }
    const client = new TelegramClient(saved, apiId, apiHash, {
      baseLogger: new Logger('none'),
      connectionRetries: telegramConfig.connectionRetries,
      floodSleepThreshold: 0,
    });
    const entry = { name, keyId, client, verified: Promise.withResolvers(), cancel: Promise.withResolvers() };
    entries.set(name, entry);
    entry.ready = activate(entry);
    return entry.ready;
  }

  async function shutdown() {
    const current = Array.from(entries.values());
    const results = await Promise.allSettled(current.map(close));
    await Promise.allSettled(current.map(entry => entry.ready));
    await Promise.allSettled(pending);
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

  function targetAccount(accountName) {
    const entry = entries.get(accountName);
    function requireActive() {
      if (!active(entry)) {
        throw Object.assign(new MonitorError('UNAVAILABLE', 'The selected Telegram account is offline.'), { retryable: true });
      }
    }
    requireActive();
    function invoke(request) {
      requireActive();
      return entry.client.invoke(request, undefined, { maxRetryCount: 0, floodSleepThreshold: 0, timeout: 10_000 });
    }
    const membership = createTargetMembership(invoke);
    return { userId: entry.userId, inspect: membership.inspect,
      async join(target) {
        const result = await membership.join(target);
        if (result.status === 'joined') entry.reader?.wake();
        return result;
      },
      cleanup: createDialogCleanup(entry.client, requireActive),
      leaveGroup: (chatId, beforeLeave) => leaveGroup(entry.client, requireActive, invoke, chatId, beforeLeave),
      getMembershipDetails: chatId => readMembershipDetails(entry.client, invoke, chatId),
      listMemberships: () => readDialogMemberships(entry.client, requireActive) };
  }
  return { connect, connectedSessions, releaseInactive, targetAccount, stop };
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
