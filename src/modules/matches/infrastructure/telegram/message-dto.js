// @ts-check
import { Api, utils } from 'teleproto';
import { captureMedia } from './media-dto.js';
import { decimal, tlType } from '../../../../telegram/tl-values.js';

/** @param {Api.Message['chat']} chat */
export function isProtectedChat(chat) {
  return Boolean(chat && 'noforwards' in chat && chat.noforwards);
}

/** @param {Api.TypeMessage} message */
export function excludesCapture(message) {
  if (!message) return false;
  return Boolean(('noforwards' in message && message.noforwards) ||
    ('chat' in message && isProtectedChat(message.chat)) || ('ttlPeriod' in message && message.ttlPeriod) ||
    ('media' in message && message.media && 'ttlSeconds' in message.media && message.media.ttlSeconds));
}

/** @param {number} [seconds] */
function isoDate(seconds) {
  return seconds == null ? null : new Date(seconds * 1000).toISOString();
}

/**
 * @param {Api.TypePeer | null | undefined} peer @param {Api.Message['chat'] | Api.Message['sender']} entity
 * @returns {'user' | 'group' | 'supergroup' | 'channel' | 'channel_or_supergroup' | null}
 */
function peerKind(peer, entity) {
  if (peer instanceof Api.PeerUser) return 'user';
  if (peer instanceof Api.PeerChat) return 'group';
  if (peer instanceof Api.PeerChannel) {
    if (entity && (('megagroup' in entity && entity.megagroup) || ('gigagroup' in entity && entity.gigagroup) ||
        ('forum' in entity && entity.forum))) return 'supergroup';
    if (entity && 'broadcast' in entity && entity.broadcast) return 'channel';
    return 'channel_or_supergroup';
  }
  return null;
}

/** @param {Api.TypePeer | null | undefined} peer */
function markedPeerId(peer) {
  return peer == null ? null : utils.getPeerId(peer);
}

/** @param {Api.Message['chat'] | Api.Message['sender']} entity */
function username(entity) {
  if (entity && 'username' in entity && entity.username != null) return entity.username;
  return entity && 'usernames' in entity ? entity.usernames?.find(entry => entry.active)?.username ?? null : null;
}

/** @param {Api.TypeMessageEntity[]} [entities] */
function captureEntities(entities) {
  const captured = [];
  for (const entity of entities ?? []) {
    const type = tlType(entity.className, 'MessageEntity');
    if (!type) continue;
    captured.push({
      type, offset: entity.offset, length: entity.length,
      ...(entity instanceof Api.MessageEntityTextUrl && { url: entity.url }),
      ...(entity instanceof Api.MessageEntityPre && { language: entity.language }),
      ...(entity instanceof Api.MessageEntityMentionName && { userId: decimal(entity.userId) }),
      ...(entity instanceof Api.MessageEntityCustomEmoji && { documentId: decimal(entity.documentId) }),
    });
  }
  return captured;
}

/** @param {Api.TypeMessageReplyHeader} [reply] */
function captureReply(reply) {
  if (reply instanceof Api.MessageReplyStoryHeader) {
    return { storyId: decimal(reply.storyId), peerId: markedPeerId(reply.peer) };
  }
  if (!(reply instanceof Api.MessageReplyHeader)) return null;
  return {
    messageId: decimal(reply.replyToMsgId),
    peerId: markedPeerId(reply.replyToPeerId),
    topMessageId: decimal(reply.replyToTopId),
    forumTopic: Boolean(reply.forumTopic),
  };
}

/** @param {Api.MessageFwdHeader} [forward] */
function captureForward(forward) {
  if (!forward) return null;
  return {
    fromId: markedPeerId(forward.fromId),
    fromName: forward.fromName ?? null,
    sentAt: isoDate(forward.date),
    messageId: decimal(forward.channelPost),
    postAuthor: forward.postAuthor ?? null,
    imported: Boolean(forward.imported),
  };
}

// Use only the entities attached to the update. The async getters can fetch from Telegram.
/** @param {Api.Message} message @param {string} chatId */
function captureChat({ chat, peerId }, chatId) {
  return {
    id: chatId,
    kind: peerKind(peerId, chat),
    title: chat && 'title' in chat ? chat.title ?? null : null,
    username: username(chat),
  };
}

/** @param {Api.Message} message @param {string | null} senderId */
function captureSender({ sender, fromId, post, peerId }, senderId) {
  const peer = fromId ?? (post ? peerId : null);
  const kind = peerKind(peer, sender);
  if (!kind) return null;
  return {
    id: kind === 'user' ? senderId : markedPeerId(peer),
    kind,
    firstName: sender && 'firstName' in sender ? sender.firstName ?? null : null,
    lastName: sender && 'lastName' in sender ? sender.lastName ?? null : null,
    title: sender && 'title' in sender ? sender.title ?? null : null,
    username: username(sender),
    ...(sender && 'verified' in sender && sender.verified && { verified: true }),
    isBot: sender instanceof Api.User ? Boolean(sender.bot) : null,
  };
}

/** @param {Api.Message['reactions']} reactions */
function captureReactions(reactions) {
  return reactions?.results?.map(({ reaction, count }) => ({
    type: tlType(reaction.className, 'Reaction'),
    emoji: 'emoticon' in reaction ? reaction.emoticon ?? null : null,
    documentId: 'documentId' in reaction ? decimal(reaction.documentId) : null,
    count,
  })) ?? null;
}

/** @param {Api.Message} message @param {string} chatId @param {string | null} senderId */
export function captureMessageDetails(message, chatId, senderId) {
  const reply = captureReply(message.replyTo);
  return {
    version: /** @type {const} */ (1),
    chat: captureChat(message, chatId),
    sender: captureSender(message, senderId),
    postAuthor: message.postAuthor ?? null,
    editedAt: isoDate(message.editDate),
    topicId: reply?.forumTopic ? reply.topMessageId ?? reply.messageId : null,
    reply,
    forward: captureForward(message.fwdFrom),
    entities: captureEntities(message.entities),
    media: captureMedia(message.media),
    groupedId: decimal(message.groupedId),
    viaBotId: decimal(message.viaBotId),
    views: message.views ?? null,
    forwards: message.forwards ?? null,
    reactions: captureReactions(message.reactions),
    replyCount: message.replies?.replies ?? null,
    ttlSeconds: message.ttlPeriod ?? null,
    outgoing: Boolean(message.out),
    post: Boolean(message.post),
    pinned: Boolean(message.pinned),
    protectedContent: Boolean(message.noforwards),
  };
}
