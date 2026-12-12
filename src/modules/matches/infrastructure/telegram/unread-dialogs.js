import { Api, utils } from 'teleproto';
import { unreadSchedule } from '../../../../config/telegram.js';
import { dialogMembership } from '../../../targets/infrastructure/telegram/targets.js';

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
      offsetPeer, offsetId, offsetDate, excludePinned, limit: unreadSchedule.pageSize, hash: 0n,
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

export async function unreadTopicPage(forum, peer, invoke) {
  const { seen, offsetTopic, offsetDate, offsetId } = forum.topics;
  const result = await invoke(new Api.messages.GetForumTopics({ peer, offsetTopic, offsetDate, offsetId, limit: unreadSchedule.pageSize }));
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
