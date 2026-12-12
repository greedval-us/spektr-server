import { Api, utils } from 'teleproto';
import { captureMedia } from './media-dto.js';
import { decimal, tlType } from '../../../../telegram/tl-values.js';

export function excludesCapture(message) {
  return Boolean(message?.noforwards || message?.chat?.noforwards || message?.ttlPeriod || message?.media?.ttlSeconds);
}

function isoDate(seconds) {
  return seconds == null ? null : new Date(seconds * 1000).toISOString();
}

function peerKind(peer, entity) {
  if (peer instanceof Api.PeerUser) return 'user';
  if (peer instanceof Api.PeerChat) return 'group';
  if (peer instanceof Api.PeerChannel) {
    if (entity?.megagroup || entity?.gigagroup || entity?.forum) return 'supergroup';
    return entity?.broadcast ? 'channel' : 'channel_or_supergroup';
  }
  return null;
}

function markedPeerId(peer) {
  return peer == null ? null : utils.getPeerId(peer);
}

function username(entity) {
  return entity?.username ?? entity?.usernames?.find(entry => entry.active)?.username ?? null;
}

function captureEntities(entities) {
  const captured = [];
  for (const entity of entities ?? []) {
    const type = tlType(entity.className, 'MessageEntity');
    if (!type) continue;
    const entry = { type, offset: entity.offset, length: entity.length };
    if (entity instanceof Api.MessageEntityTextUrl) entry.url = entity.url;
    if (entity instanceof Api.MessageEntityPre) entry.language = entity.language;
    if (entity instanceof Api.MessageEntityMentionName) entry.userId = decimal(entity.userId);
    if (entity instanceof Api.MessageEntityCustomEmoji) entry.documentId = decimal(entity.documentId);
    captured.push(entry);
  }
  return captured;
}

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

export function captureMessageDetails(message, chatId, senderId) {
  // These getters read entities attached to the update. Their async counterparts can fetch from Telegram.
  const { chat, sender } = message;
  const senderPeer = message.fromId ?? (message.post ? message.peerId : null);
  const senderKind = peerKind(senderPeer, sender);
  const reply = captureReply(message.replyTo);
  return {
    version: 1,
    chat: {
      id: chatId,
      kind: peerKind(message.peerId, chat),
      title: chat?.title ?? null,
      username: username(chat),
    },
    sender: senderKind ? {
      id: senderKind === 'user' ? senderId : markedPeerId(senderPeer),
      kind: senderKind,
      firstName: sender?.firstName ?? null,
      lastName: sender?.lastName ?? null,
      title: sender?.title ?? null,
      username: username(sender),
      isBot: sender instanceof Api.User ? Boolean(sender.bot) : null,
    } : null,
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
    reactions: message.reactions?.results?.map(({ reaction, count }) => ({
      type: tlType(reaction.className, 'Reaction'),
      emoji: reaction.emoticon ?? null,
      documentId: decimal(reaction.documentId),
      count,
    })) ?? null,
    replyCount: message.replies?.replies ?? null,
    ttlSeconds: message.ttlPeriod ?? null,
    outgoing: Boolean(message.out),
    post: Boolean(message.post),
    pinned: Boolean(message.pinned),
    protectedContent: Boolean(message.noforwards),
  };
}
