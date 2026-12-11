import { Api, utils } from 'teleproto';
import { dialogMembership, safeError } from './targets.js';

const PAGE_SIZE = 100;

function hasUnread(row) {
  return row.unreadCount > 0 && Number.isInteger(row.readInboxMaxId) &&
    row.readInboxMaxId >= 0 && row.topMessage > row.readInboxMaxId;
}

export async function unreadDialogs(invoke, includeDiscussions, canReadChat = () => true) {
  const pending = new Map();
  const discussions = new Map();
  let offsetPeer = new Api.InputPeerEmpty();
  let offsetPeerId;
  let offsetId = 0;
  let offsetDate = 0;
  let excludePinned = false;
  while (true) {
    // Omitting folderId includes the main list and the archive.
    const result = await invoke(new Api.messages.GetDialogs({
      offsetPeer, offsetId, offsetDate, excludePinned, limit: PAGE_SIZE, hash: 0n,
    }));
    const entities = new Map([...result.chats, ...result.users]
      .filter(e => !(e instanceof Api.UserEmpty))
      .map(e => [utils.getPeerId(e), e]));
    for (const dialog of result.dialogs) {
      if (!(dialog instanceof Api.Dialog)) continue;
      const id = utils.getPeerId(dialog.peer);
      const entity = entities.get(id);
      if (pending.has(id) || !dialogMembership(entity) || entity.min || entity.bannedRights?.viewMessages) continue;
      if (!canReadChat(id)) continue;
      if (includeDiscussions && entity instanceof Api.Channel && entity.broadcast && entity.hasLink) {
        discussions.set(id, { entity, discussion: true });
      }
      if (entity.forum) {
        pending.set(id, { entity, topics: { seen: new Set(), offsetTopic: 0, offsetDate: 0, offsetId: 0 } });
      } else if (hasUnread(dialog)) {
        pending.set(id, { entity, cursor: dialog.readInboxMaxId, top: dialog.topMessage });
      }
    }
    if (!(result instanceof Api.messages.DialogsSlice) || !result.dialogs.length) break;
    // Deleted users and minimal entities do not provide a usable pagination peer.
    // Resume from the last addressable dialog, even if Telegram repeats its trailing neighbors.
    let nextPeer;
    const last = result.dialogs.findLast(dialog => {
      if (!(dialog instanceof Api.Dialog) || dialog.pinned) return false;
      const entity = entities.get(utils.getPeerId(dialog.peer));
      if (!entity) return false;
      try {
        nextPeer = utils.getInputPeer(entity);
        return true;
      } catch {
        return false;
      }
    });
    if (!last) {
      if (excludePinned) break;
      excludePinned = true;
      continue;
    }
    const lastPeer = utils.getPeerId(last.peer);
    if (offsetId === last.topMessage && offsetPeerId === lastPeer) break;
    excludePinned = true;
    offsetPeerId = lastPeer;
    offsetId = last.topMessage;
    offsetPeer = nextPeer;
    offsetDate = result.messages.find(m => m.id === offsetId && m.peerId && utils.getPeerId(m.peerId) === lastPeer)?.date ?? 0;
  }
  return { pending: [...pending.values()], discussions };
}

async function unreadTopicPage(forum, peer, invoke) {
  const { seen, offsetTopic, offsetDate, offsetId } = forum.topics;
  const result = await invoke(new Api.messages.GetForumTopics({ peer, offsetTopic, offsetDate, offsetId, limit: PAGE_SIZE }));
  const next = [];
  for (const topic of result.topics) {
    if (seen.has(topic.id)) continue;
    seen.add(topic.id);
    if (topic instanceof Api.ForumTopic && !topic.short && hasUnread(topic)) {
      next.push({ entity: forum.entity, joinedAt: forum.joinedAt, topicId: topic.id,
        cursor: topic.readInboxMaxId, top: topic.topMessage });
    }
  }
  const last = result.topics.findLast(t => t instanceof Api.ForumTopic);
  if (seen.size < result.count && last && last.id !== offsetTopic) {
    forum.topics.offsetTopic = last.id;
    forum.topics.offsetId = last.topMessage;
    forum.topics.offsetDate = result.orderByCreateDate ? last.date :
      result.messages.find(m => m.id === last.topMessage)?.date ?? 0;
    next.push(forum);
  }
  return next;
}

function acknowledge(peer, topicId, cursor) {
  if (topicId) {
    return new Api.messages.ReadDiscussion({ peer, msgId: topicId, readMaxId: cursor });
  }
  return peer instanceof Api.InputPeerChannel
    ? new Api.channels.ReadHistory({ channel: utils.getInputChannel(peer), maxId: cursor })
    : new Api.messages.ReadHistory({ peer, maxId: cursor });
}

// null means Telegram has established that we may no longer read this chat.
// A confirmed member without a timestamp starts at Telegram's inbox cursor.
async function joinedAt(entity, peer, invoke) {
  if (entity instanceof Api.Channel) {
    // The date on a full joined Channel is the current user's join date.
    if (entity.date > 0) return entity.date;
    const { participant } = await invoke(new Api.channels.GetParticipant({
      channel: utils.getInputChannel(peer), participant: new Api.InputPeerSelf(),
    }));
    if (!participant || participant instanceof Api.ChannelParticipantLeft || participant.left ||
        participant.bannedRights?.viewMessages) return null;
    return participant.date ?? 0;
  }
  if (entity.creator) return entity.date ?? 0;
  const { fullChat, users, chats } = await invoke(new Api.messages.GetFullChat({ chatId: entity.id }));
  const current = chats.find(chat => chat instanceof Api.Chat && String(chat.id) === String(entity.id));
  if (!dialogMembership(current)) return null;
  const members = fullChat.participants;
  if (members instanceof Api.ChatParticipantsForbidden) return members.selfParticipant?.date ?? 0;
  const selfId = users.find(user => user.self)?.id;
  const participant = members.participants?.find(p => String(p.userId) === String(selfId));
  return participant ? participant.date ?? 0 : null;
}

export async function readUnreadPage(chat, { client, request, invoke, check, processMessage }) {
  const peer = utils.getInputPeer(chat.entity);
  if (chat.joinedAt === undefined) chat.joinedAt = await joinedAt(chat.entity, peer, invoke);
  if (chat.joinedAt === null) return [];
  if (chat.topics) return unreadTopicPage(chat, peer, invoke);
  const messages = await request(() => client.getMessages(peer, {
    reverse: true, minId: chat.cursor, maxId: chat.top + 1, limit: PAGE_SIZE, replyTo: chat.topicId,
  }));
  let processedThrough = chat.cursor;
  let writeError;
  for (const message of messages) {
    check();
    if (message.id <= processedThrough || message.id > chat.top) continue;
    if (message instanceof Api.Message && !chat.entity.noforwards && message.date >= chat.joinedAt) {
      try {
        await processMessage(message);
      } catch (error) {
        writeError = safeError(error);
        if (writeError.code === 'RESOURCE_EXHAUSTED') throw writeError;
        break;
      }
    }
    processedThrough = message.id;
  }
  // Newly joined public groups can expose years of history behind the inbox
  // cursor. Seek directly to the last message strictly before the join date.
  if (processedThrough < chat.top && messages.length === PAGE_SIZE &&
      messages.every(m => m.date < chat.joinedAt)) {
    const [beforeJoin] = await request(() => client.getMessages(peer, { offsetDate: chat.joinedAt, limit: 1, replyTo: chat.topicId }));
    if (beforeJoin?.date < chat.joinedAt && beforeJoin.id > processedThrough) {
      processedThrough = Math.min(beforeJoin.id, chat.top);
    }
  }
  const progressed = processedThrough > chat.cursor;
  if (progressed && await invoke(acknowledge(peer, chat.topicId, processedThrough)) === false) {
    throw new Error('Telegram did not acknowledge this page.');
  }
  if (writeError) throw writeError;
  return progressed && processedThrough < chat.top ? [{ ...chat, cursor: processedThrough }] : [];
}
