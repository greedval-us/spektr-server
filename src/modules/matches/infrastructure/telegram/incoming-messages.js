import { logEvent } from '../../../../shared/logger.ts';
import { Api, utils } from 'teleproto';
import { pendingDiscussionCheck } from './discussion-updates.js';
import { captureMessageDetails, excludesCapture } from './message-dto.js';
import { dialogMembership } from '../../../../telegram/dialog-membership.js';

function isGroupMessage(message) {
  return message instanceof Api.Message &&
    (message.peerId instanceof Api.PeerChat || message.peerId instanceof Api.PeerChannel);
}

export function normalizeMessage(account, message) {
  if (!isGroupMessage(message) || excludesCapture(message)) return null;
  return toMessage(account, message, utils.getPeerId(message.peerId));
}

function toMessage(account, message, chatId) {
  const { fromId } = message;
  const userId = fromId instanceof Api.PeerUser ? fromId.userId : null;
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

const readCancelled = Symbol('readCancelled');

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
function readableInGroup({ chat, date }) {
  if (!chat) return true;
  if (!dialogMembership(chat) || chat.bannedRights?.viewMessages) return false;
  return !(chat instanceof Api.Channel && !chat.min && chat.date > date);
}

function withOrigin(entry, message, chatId, discussion) {
  const normalized = toMessage(entry.name, message, chatId);
  normalized.details.sessionUserId = entry.userId;
  if (discussion) {
    entry.discussions?.rememberThread(discussion);
    const postUrl = `https://t.me/c/${discussion.channelId.slice('-100'.length)}/${discussion.postId}`;
    normalized.details.discussion = { ...discussion, postUrl, commentUrl: `${postUrl}?comment=${message.id}` };
  }
  return normalized;
}

export function createMessageHandler({ onMessage, shouldRead, canReadChat = () => true, isStopping }) {
  const pending = new Set();

  async function processMessage(entry, message, discussion, loadRoot) {
    if (!isGroupMessage(message)) return;
    const chatId = utils.getPeerId(message.peerId);
    const allowed = id => canReadChat(entry.name, entry.userId, id);
    const enabled = () => !isStopping() && !entry.closing && shouldRead() && allowed(chatId);
    if (!enabled() || excludesCapture(message)) return;
    if (!discussion && !readableInGroup(message)) return;
    if (!discussion && entry.discussions && message.replyTo) {
      const fetch = loadRoot ? undefined : liveRoots(entry.client, message.chat, chatId, enabled);
      discussion = await entry.discussions.resolveOrigin(message, chatId, loadRoot, fetch);
      if (!enabled()) return;
    }
    if (discussion === pendingDiscussionCheck) {
      if (!loadRoot) entry.reader?.wake();
      return;
    }
    if (entry.discussions?.isProtectedSource(discussion)) return;
    if (discussion && (chatId !== discussion.discussionChatId || !allowed(discussion.channelId))) return;
    return onMessage(withOrigin(entry, message, chatId, discussion));
  }

  async function receive(entry, { message }) {
    if (isStopping() || entry.closing) return;
    let work;
    try {
      if (!isGroupMessage(message)) return;
      work = entry.verified.promise.then(accepted => {
        if (accepted) return processMessage(entry, message);
      });
      pending.add(work);
      await work;
    } catch (error) {
      if (error === readCancelled || isStopping() || entry.closing) return;
      entry.reader?.wake();
      logEvent('telegram.message.failed', { accountName: entry.name });
    } finally {
      pending.delete(work);
    }
  }

  return { processMessage, receive, drain: () => Promise.allSettled(pending) };
}
