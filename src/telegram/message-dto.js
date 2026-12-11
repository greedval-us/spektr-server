import { Api, utils } from 'teleproto';

export function excludesCapture(message) {
  return Boolean(message?.noforwards || message?.chat?.noforwards || message?.ttlPeriod || message?.media?.ttlSeconds);
}

function decimal(value) {
  // Teleproto decodes TL longs as BigInteger. IDs and file sizes must keep their precision.
  return value == null ? null : String(value);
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

function tlType(className, prefix) {
  if (!className?.startsWith(prefix)) return null;
  const type = className.slice(prefix.length);
  return type ? type[0].toLowerCase() + type.slice(1) : null;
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

function capturePhoto(media) {
  const sizes = (media.photo?.sizes ?? [])
    .filter(size => Number.isFinite(size.w) && Number.isFinite(size.h))
    .map(size => ({ width: size.w, height: size.h, size: size.size ?? null }));
  return {
    type: 'photo',
    id: decimal(media.photo?.id),
    spoiler: Boolean(media.spoiler),
    ttlSeconds: media.ttlSeconds ?? null,
    sizes,
  };
}

function captureDocument(media) {
  const { document } = media;
  const attributes = document?.attributes ?? [];
  const video = attributes.find(attribute => attribute instanceof Api.DocumentAttributeVideo);
  const audio = attributes.find(attribute => attribute instanceof Api.DocumentAttributeAudio);
  const dimensions = video ?? attributes.find(attribute => attribute instanceof Api.DocumentAttributeImageSize);
  return {
    type: 'document',
    id: decimal(document?.id),
    mimeType: document?.mimeType ?? null,
    size: decimal(document?.size),
    fileName: attributes.find(attribute => attribute instanceof Api.DocumentAttributeFilename)?.fileName ?? null,
    width: dimensions?.w ?? null,
    height: dimensions?.h ?? null,
    duration: video?.duration ?? audio?.duration ?? null,
    spoiler: Boolean(media.spoiler),
    ttlSeconds: media.ttlSeconds ?? null,
    video: Boolean(media.video || video),
    voice: Boolean(media.voice || audio?.voice),
    round: Boolean(media.round || video?.roundMessage),
    sticker: attributes.some(attribute => attribute instanceof Api.DocumentAttributeSticker),
    animated: attributes.some(attribute => attribute instanceof Api.DocumentAttributeAnimated),
  };
}

function captureMedia(media) {
  if (!media || media instanceof Api.MessageMediaEmpty) return null;
  if (media instanceof Api.MessageMediaPhoto) return capturePhoto(media);
  if (media instanceof Api.MessageMediaDocument) return captureDocument(media);
  if (media instanceof Api.MessageMediaWebPage) {
    const { webpage } = media;
    return {
      type: 'webPage',
      url: webpage?.url ?? null,
      title: webpage?.title ?? null,
      description: webpage?.description ?? null,
      siteName: webpage?.siteName ?? null,
    };
  }
  if (media instanceof Api.MessageMediaPoll) {
    const { poll, results } = media;
    return {
      type: 'poll',
      id: decimal(poll?.id),
      question: poll?.question?.text ?? null,
      answers: (poll?.answers ?? []).map(answer => answer.text?.text ?? null),
      totalVoters: results?.totalVoters ?? null,
      closed: Boolean(poll?.closed),
    };
  }
  const type = tlType(media.className, 'MessageMedia');
  return type ? { type } : null;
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
