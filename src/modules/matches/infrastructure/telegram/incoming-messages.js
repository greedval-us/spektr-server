// @ts-check
/** @import { MessageEntry, MessageHandlerOptions, LoadRoot, FetchRoots } from './types.ts' */
/** @import { Discussion, IncomingMessage } from '../../domain/message.ts' */
import { logEvent } from '../../../../shared/logger.ts';
import { Api, utils } from 'teleproto';
import { pendingDiscussionCheck } from './discussion-updates.js';
import { discussionLinks } from '../../domain/telegram-links.ts';
import { isPositiveId } from '../../../../validation.js';
import { captureMessageDetails, excludesCapture } from './message-dto.js';
import { dialogMembership } from '../../../../telegram/dialog-membership.js';

/** @param {unknown} message @returns {message is Api.Message} */
function isGroupMessage(message) {
  return message instanceof Api.Message &&
    (message.peerId instanceof Api.PeerChat || message.peerId instanceof Api.PeerChannel);
}

/** @param {string} account @param {unknown} message */
export function normalizeMessage(account, message) {
  if (!isGroupMessage(message) || excludesCapture(message)) return null;
  return toMessage(account, message, utils.getPeerId(message.peerId));
}

/** @param {string} account @param {Api.Message} message @param {string} chatId */
function toMessage(account, message, chatId) {
  const { fromId } = message;
  const userId = fromId instanceof Api.PeerUser ? String(fromId.userId) : null;
  const senderId = isPositiveId(userId) ? userId : null;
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

const readCancelled = Symbol('readCancelled');

/** @param {MessageEntry['client']} client @param {Api.Message['chat']} chat @param {string} chatId @param {() => boolean} enabled @returns {FetchRoots | undefined} */
function liveRoots(client, chat, chatId, enabled) {
  if (!client?.getMessages || !(chat instanceof Api.Channel) || chat.min || chat.accessHash == null ||
      utils.getPeerId(chat) !== chatId) return;
  function check() {
    if (!enabled()) throw readCancelled;
  }
  return ids => {
    check();
    const run = () => client.getMessages(utils.getInputPeer(chat), { ids });
    return client.withDispatchCheck ? client.withDispatchCheck(check, run) : run();
  };
}

// A fresh discussion scan has already verified access through the channel.
// Cached links can only enrich messages readable in the group itself.
/** @param {Api.Message} message */
function readableInGroup({ chat, date }) {
  if (!chat) return true;
  if (!dialogMembership(chat) || ('bannedRights' in chat && chat.bannedRights?.viewMessages)) return false;
  return !(chat instanceof Api.Channel && !chat.min && chat.date > date);
}

/** @param {MessageEntry} entry @param {Api.Message} message @param {string} chatId @param {Discussion} [discussion] @returns {IncomingMessage} */
function withOrigin(entry, message, chatId, discussion) {
  const normalized = toMessage(entry.name, message, chatId);
  if (discussion) entry.discussions?.rememberThread(discussion);
  const details = {
    ...normalized.details,
    ...(entry.userId && { sessionUserId: entry.userId }),
    ...(discussion && { discussion: { ...discussion, ...discussionLinks(discussion, chatId, normalized.messageId) } }),
  };
  return { ...normalized, details };
}

/** @param {MessageHandlerOptions} options */
export function createMessageHandler({ deferred, onMessage, shouldRead, canReadChat = () => true, isStopping }) {
  /** @type {Set<Promise<void>>} */
  const pending = new Set();

  /** @param {MessageEntry} entry @param {Api.Message} message @param {Discussion} [source] @param {LoadRoot} [loadRoot] @param {string} [visitorId] @param {() => Promise<void>} [defer] @param {boolean} [edited] */
  async function processMessage(entry, message, source, loadRoot, visitorId, defer, edited = false) {
    if (!isGroupMessage(message)) return;
    /** @type {Discussion | typeof pendingDiscussionCheck | undefined} */
    let discussion = source;
    const chatId = utils.getPeerId(message.peerId);
    /** @param {string} id */
    const allowed = id => canReadChat(entry.name, entry.userId ?? '', id);
    const enabled = () => !isStopping() && !entry.closing && shouldRead() && allowed(chatId);
    if (!enabled() || excludesCapture(message)) return;
    if (visitorId) {
      if (visitorId !== chatId || (message.chat && 'bannedRights' in message.chat && message.chat.bannedRights?.viewMessages)) return;
    } else if (!discussion && !readableInGroup(message)) return;
    if (!discussion && entry.discussions && message.replyTo) {
      const fetch = loadRoot ? undefined : liveRoots(entry.client, message.chat, chatId, enabled);
      discussion = await entry.discussions.resolveOrigin(message, chatId, loadRoot, fetch);
      if (!enabled()) return;
    }
    if (discussion === pendingDiscussionCheck) {
      if (defer) await defer();
      else if (!loadRoot) entry.reader?.wake();
      return;
    }
    if (entry.discussions?.isProtectedSource(discussion)) return;
    if (discussion && (chatId !== discussion.discussionChatId || !allowed(discussion.channelId))) return;
    const incoming = withOrigin(entry, message, chatId, discussion);
    try {
      await onMessage(edited ? { ...incoming, liveEdit: true } : incoming);
    } catch (error) {
      if (edited && defer) await defer();
      throw error;
    }
  }

  /** @param {MessageEntry} entry @param {{message: Api.TypeMessage, edited?: boolean}} event */
  async function receive(entry, { message, edited }) {
    if (isStopping() || entry.closing) return;
    let work;
    try {
      if (!isGroupMessage(message)) return;
      // The sequential reader owns the durable cursor. Under load it will replay
      // excess updates without holding an unbounded number of message bodies.
      if (!edited && pending.size >= 128 && entry.reader) {
        entry.reader.wake();
        return;
      }
      work = entry.verified.promise.then(accepted => {
        if (accepted) {
          entry.health?.message();
          const userId = entry.userId;
          const retry = edited && deferred && userId ? async () => {
            await deferred.enqueue(userId, { chatId: utils.getPeerId(message.peerId), messageId: message.id, edited: true });
            entry.reader?.wake();
          } : undefined;
          if (retry && pending.size >= 128) return retry();
          return processMessage(entry, message, undefined, undefined, undefined, retry, edited);
        }
      });
      pending.add(work);
      await work;
    } catch (error) {
      if (error === readCancelled || isStopping() || entry.closing) return;
      entry.reader?.wake();
      logEvent('telegram.message.failed', { accountName: entry.name });
    } finally {
      if (work) pending.delete(work);
    }
  }

  return { processMessage, receive, drain: () => Promise.allSettled(pending) };
}
