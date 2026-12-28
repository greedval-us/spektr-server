// @ts-check
/** @import { MessageEntry, MessageHandlerOptions, LoadRoot, FetchRoots } from './types.ts' */
/** @import { DiscussionOrigin, IncomingMessage } from '../../domain/message.ts' */
/** @import { Edit, Reply } from '../../ports/history.ts' */
import { replyIds } from './reply-check.ts';
import { CommentWindow } from '../../domain/comment-window.ts';
import { monitoringStart } from '../../domain/history-position.ts';
import { LiveDeliveries } from '../../application/live-deliveries.ts';
import { telegramConfig } from '../../../../config/telegram.js';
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
    return client.withDispatchCheck ? client.withDispatchCheck(check, run, 'live') : run();
  };
}

// A fresh discussion scan has already verified access through the channel.
// Cached links can only enrich messages readable in the group itself.
/** @param {Api.Message} message */
function readableInGroup({ chat, date, peerId }) {
  if (!chat) return true;
  if (dialogMembership(chat)?.chatId !== utils.getPeerId(peerId) ||
      ('bannedRights' in chat && chat.bannedRights?.viewMessages)) return false;
  return !(chat instanceof Api.Channel && !chat.min && chat.date > date);
}

/** @param {MessageEntry} entry @param {Api.Message} message @param {string} chatId @param {DiscussionOrigin} [discussion] @returns {IncomingMessage} */
function withOrigin(entry, message, chatId, discussion) {
  const normalized = toMessage(entry.name, message, chatId);
  const details = {
    ...normalized.details,
    ...(entry.userId && { sessionUserId: entry.userId }),
    ...(discussion && { discussion: {
      channelId: discussion.channelId, postId: discussion.postId,
      discussionChatId: discussion.discussionChatId, rootId: discussion.rootId,
      ...discussionLinks(discussion, chatId, normalized.messageId),
    } }),
  };
  return { ...normalized, details };
}

/** @param {MessageHandlerOptions} options */
export function createMessageHandler({ historyEnabled = false, deferred, pressure, onMessage, shouldRead, canReadChat = () => true, isStopping }) {
  /** @type {LiveDeliveries<MessageEntry>} */
  const deliveries = new LiveDeliveries(telegramConfig.maxPendingPerAccount, telegramConfig.maxPendingMessages);
  /** @type {WeakSet<Promise<void>>} */
  const observedWrites = new WeakSet();

  /** @param {MessageEntry} entry @param {Api.Message} message */
  function restricted(entry, message) {
    if (!excludesCapture(message)) return false;
    entry.discussions?.restrictedMessage(message);
    return true;
  }

  /** @param {MessageEntry} entry @param {Api.Message} message @param {DiscussionOrigin} [source] @param {LoadRoot} [loadRoot] @param {string} [visitorId] @param {() => Promise<void>} [defer] @param {Edit} [edit] */
  async function processMessage(entry, message, source, loadRoot, visitorId, defer, edit) {
    if (!isGroupMessage(message)) return;
    /** @type {DiscussionOrigin | typeof pendingDiscussionCheck | undefined} */
    let discussion = source;
    const chatId = utils.getPeerId(message.peerId);
    /** @param {string} id */
    const allowed = id => canReadChat(entry.name, entry.userId ?? '', id);
    const enabled = () => !isStopping() && !entry.closing && shouldRead() && allowed(chatId);
    if (!enabled() || restricted(entry, message) || message.date < monitoringStart(entry.monitoring, chatId)) return;
    if (visitorId) {
      if (visitorId !== chatId || (message.chat && 'bannedRights' in message.chat && message.chat.bannedRights?.viewMessages)) return;
    } else if (!discussion && !readableInGroup(message)) return;
    if (!discussion && entry.discussions && message.replyTo) {
      const fetch = loadRoot ? undefined : liveRoots(entry.client, message.chat, chatId, enabled);
      const delivery = entry.discussions.watchDelivery(message, chatId);
      try {
        discussion = await entry.discussions.resolveOrigin(message, chatId, loadRoot, fetch, Boolean(visitorId));
        if (!delivery.valid()) discussion = pendingDiscussionCheck;
      } finally {
        delivery.release();
      }
      if (!enabled()) return;
    }
    if (discussion === pendingDiscussionCheck) {
      if (defer) await defer();
      else if (!loadRoot) entry.reader?.wake();
      return;
    }
    if (entry.discussions?.isProtectedSource(discussion)) return;
    if (discussion && (chatId !== discussion.discussionChatId || !allowed(discussion.channelId))) return;
    if (discussion && message.date < monitoringStart(entry.monitoring, discussion.channelId)) return;
    // Only a fresh channel scan can renew a proof. Cache hits and edits cannot.
    if (source && !visitorId) entry.discussions?.rememberThread(source);
    if (discussion && !CommentWindow.accepts(discussion.postDate, message.date)) return;
    if (!visitorId && !source) entry.discussions?.observeMessage(message, chatId);
    const incoming = withOrigin(entry, message, chatId, discussion);
    if (edit?.edited) {
      incoming.liveEdit = true;
      if (incoming.details && edit.editPts) incoming.details.editPts = edit.editPts;
    }
    await onMessage(incoming);
  }

  /** @param {MessageEntry} entry @param {Reply} item */
  async function deferOverflow(entry, item) {
    if (!await entry.verified.promise || !entry.userId || !deferred) return;
    entry.health?.message();
    if (!shouldRead() || !canReadChat(entry.name, entry.userId, item.chatId)) return;
    const saved = deferred.enqueue(entry.userId, item);
    // One queued revision can absorb many edits while PostgreSQL is busy.
    if (observedWrites.has(saved)) return deferred.beginEdit ? saved : undefined;
    observedWrites.add(saved);
    await saved;
    entry.reader?.wake();
  }

  /** @param {MessageEntry} entry @param {unknown} error */
  function failed(entry, error) {
    if (error === readCancelled || isStopping() || entry.closing) return;
    entry.reader?.wake();
    logEvent('telegram.message.failed', { accountName: entry.name });
  }

  /** @param {MessageEntry} entry @param {Api.Message} message @param {Reply} item */
  async function prepare(entry, message, item) {
    if (!await entry.verified.promise) return;
    entry.health?.message();
    const userId = entry.userId;
    if (message.date < monitoringStart(entry.monitoring, item.chatId)) return;
    if (!item.edited || !deferred || !userId) return {};
    if (!shouldRead() || !canReadChat(entry.name, userId, item.chatId) || !readableInGroup(message)) return;
    return { userId, receipt: await deferred.beginEdit?.(userId, item) };
  }

  /** @param {MessageEntry} entry @param {Api.Message} message @param {Reply} item
   * @param {Awaited<ReturnType<typeof prepare>>} prepared */
  async function deliver(entry, message, item, prepared) {
    if (!prepared) return;
    const { userId, receipt } = prepared;
    if (!userId || !deferred) return processMessage(entry, message, undefined, undefined, undefined, undefined, item);
    let attempted = false;
    const defer = async () => {
      attempted = true;
      if (receipt) await receipt.finish(true);
      else await deferred.enqueue(userId, item);
      entry.reader?.wake();
    };
    try {
      await processMessage(entry, message, undefined, undefined, undefined, defer, item);
    } catch (error) {
      if (!attempted && (receipt || (error !== readCancelled && !entry.closing && !isStopping()))) await defer();
      throw error;
    }
    if (!attempted && receipt) await receipt.finish(Boolean(entry.closing) || isStopping());
  }

  /** @param {MessageEntry} entry @param {{message: Api.TypeMessage} & Edit} event */
  async function receive(entry, { message, ...edit }) {
    if (isStopping() || entry.closing || !isGroupMessage(message) || restricted(entry, message)) return;
    try {
      const chatId = utils.getPeerId(message.peerId);
      if (message.date < monitoringStart(entry.monitoring, chatId)) return;
      if (deliveries.busy(entry) || pressure?.paused) {
        // New messages can be recovered from the cursor. Edits need a durable marker.
        if (!edit.edited && (entry.reader || historyEnabled)) {
          // Before verification the reader is absent. Its first scan starts on activation.
          if (entry.userId && shouldRead() && canReadChat(entry.name, entry.userId, chatId)) entry.reader?.wake();
          return;
        }
        if (edit.edited && deferred) {
          const saved = deliveries.track(deferOverflow(entry, { chatId, messageId: message.id, ...replyIds(message), ...edit }));
          if (deferred.beginEdit) await saved;
          else void saved.catch(error => failed(entry, error));
          return;
        }
      }
      const item = { chatId, messageId: message.id, ...replyIds(message), ...edit };
      // A protected edit is excluded before it joins the per-message queue.
      // It must still revoke an older body waiting for verification or a write.
      const queued = entry.discussions?.watchDelivery(message, chatId);
      try {
        await deliveries.run(entry, chatId + ':' + message.id, prepare(entry, message, item),
          async prepared => {
            if (!queued || queued.valid()) return deliver(entry, message, item, prepared);
            await prepared?.receipt?.finish(true);
            entry.reader?.wake();
          });
      } finally {
        queued?.release();
      }
    } catch (error) {
      failed(entry, error);
    }
  }

  return { processMessage, receive, drain: () => deliveries.drain() };
}
