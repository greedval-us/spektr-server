import { Api, utils } from 'teleproto';
import { pendingDiscussionCheck } from './discussion-updates.js';
import { captureMessageDetails, excludesCapture } from './message-dto.js';
import { dialogMembership } from './targets.js';

function isGroupMessage(message) {
  return message instanceof Api.Message &&
    (message.peerId instanceof Api.PeerChat || message.peerId instanceof Api.PeerChannel);
}

export function normalizeMessage(account, message) {
  if (!isGroupMessage(message) || excludesCapture(message)) return null;
  const { peerId, fromId } = message;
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

export function createMessageHandler({ onMessage, shouldRead, isStopping }) {
  const pending = new Set();

  function processMessage(entry, message, discussion) {
    // Only a fresh discussion scan verifies access through the channel.
    // A cached link adds context to a group message after its own access checks.
    const chat = message.chat;
    if (!discussion && chat && (!dialogMembership(chat) || chat.bannedRights?.viewMessages)) return;
    if (!discussion && chat instanceof Api.Channel && !chat.min && chat.date > message.date) return;
    discussion ??= entry.discussions?.liveOrigin(message);
    if (discussion === pendingDiscussionCheck || entry.discussions?.isProtectedSource(discussion)) return;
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
    if (isStopping() || entry.closing) return;
    let work;
    try {
      if (!isGroupMessage(message)) return;
      work = entry.verified.promise.then(accepted => {
        if (accepted && shouldRead()) return processMessage(entry, message);
      });
      pending.add(work);
      await work;
    } catch {
      entry.reader?.wake();
      console.error(`Telegram message processing failed for account ${JSON.stringify(entry.name)}.`);
    } finally {
      pending.delete(work);
    }
  }

  return { processMessage, receive, drain: () => Promise.allSettled(pending) };
}
