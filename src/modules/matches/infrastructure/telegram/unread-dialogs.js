// @ts-check
/** @import { Forum, Unread, DiscussionDialog } from './types.ts' */
/** @import { Invoke } from '../../../../telegram/types.ts' */
import { Api, helpers, utils } from 'teleproto';
import { unreadSchedule } from '../../../../config/telegram.js';
import { dialogMembership, isGroup } from '../../../../telegram/dialog-membership.js';

/** @typedef {Api.messages.Dialogs | Api.messages.DialogsSlice} DialogPage */
/** @typedef {Map<string, Api.TypeChat | Api.User>} DialogEntities */
/** @typedef {{ offsetPeer: Api.TypeInputPeer, offsetId: number, offsetDate: number }} DialogCursor */

/** @param {Api.Dialog | Api.ForumTopic} row */
function hasUnread(row) {
  return row.unreadCount > 0 && Number.isInteger(row.readInboxMaxId) &&
    row.readInboxMaxId >= 0 && row.topMessage > row.readInboxMaxId;
}

/** @param {Api.TypeMessage | undefined} message */
function messageDate(message) {
  return message && 'date' in message ? message.date ?? 0 : 0;
}

/** @param {DialogPage} page */
function dialogEntities(page) {
  /** @type {DialogEntities} */
  const entities = new Map();
  for (const chat of page.chats) entities.set(utils.getPeerId(chat), chat);
  for (const user of page.users) {
    if (user instanceof Api.User) entities.set(utils.getPeerId(user), user);
  }
  return entities;
}

// Deleted users and minimal entities may not provide a usable pagination peer.
/** @param {DialogPage} page @param {DialogEntities} entities */
function nextOffset(page, entities) {
  for (let i = page.dialogs.length - 1; i >= 0; i--) {
    const dialog = page.dialogs[i];
    if (!(dialog instanceof Api.Dialog) || dialog.pinned) continue;
    const peerId = utils.getPeerId(dialog.peer);
    const entity = entities.get(peerId);
    if (!entity) continue;
    let offsetPeer;
    try {
      offsetPeer = utils.getInputPeer(entity);
    } catch {
      continue;
    }
    const offsetId = dialog.topMessage;
    const message = page.messages.find(m => m.id === offsetId && m.peerId && utils.getPeerId(m.peerId) === peerId);
    return { key: peerId + ':' + offsetId, cursor: { offsetPeer, offsetId, offsetDate: messageDate(message) } };
  }
}

/** @param {Invoke} invoke */
async function* dialogPages(invoke) {
  /** @type {DialogCursor} */
  let cursor = { offsetPeer: new Api.InputPeerEmpty(), offsetId: 0, offsetDate: 0 };
  /** @type {Set<string>} */
  const seen = new Set();
  let excludePinned = false;
  while (true) {
    // Omitting folderId includes the main list and the archive.
    const result = await invoke(new Api.messages.GetDialogs({
      ...cursor, excludePinned, limit: unreadSchedule.pageSize, hash: helpers.returnBigInt(0),
    }));
    if (!('dialogs' in result) || !result.dialogs.length) return;
    const entities = dialogEntities(result);
    yield { dialogs: result.dialogs, entities };
    if (!(result instanceof Api.messages.DialogsSlice)) return;
    const next = nextOffset(result, entities);
    if (next) {
      if (seen.has(next.key)) return;
      seen.add(next.key);
      cursor = next.cursor;
    } else if (excludePinned) return;
    // A pinned-only first page needs a second request from the beginning.
    excludePinned = true;
  }
}

/** @param {unknown} entity @returns {entity is Api.Chat | Api.Channel} */
function isReadableGroup(entity) {
  return isGroup(entity) && dialogMembership(entity) !== null &&
    !('min' in entity && entity.min) && !('bannedRights' in entity && entity.bannedRights?.viewMessages);
}

/** @param {Invoke} invoke @param {boolean} includeDiscussions @param {(id:string) => boolean} [canReadChat] */
export async function unreadDialogs(invoke, includeDiscussions, canReadChat = () => true) {
  /** @type {Map<string, Forum | Unread>} */
  const pending = new Map();
  /** @type {Map<string, DiscussionDialog>} */
  const discussions = new Map();
  for await (const { dialogs, entities } of dialogPages(invoke)) {
    for (const dialog of dialogs) {
      if (!(dialog instanceof Api.Dialog)) continue;
      const id = utils.getPeerId(dialog.peer);
      const entity = entities.get(id);
      if (pending.has(id) || !isReadableGroup(entity) || !canReadChat(id)) continue;
      if (includeDiscussions && entity instanceof Api.Channel && entity.broadcast && entity.hasLink) {
        discussions.set(id, { entity, discussion: true });
      }
      if ('forum' in entity && entity.forum) {
        pending.set(id, { entity, topics: { seen: new Set(), offsetTopic: 0, offsetDate: 0, offsetId: 0 } });
      } else if (hasUnread(dialog)) {
        pending.set(id, { entity, cursor: dialog.readInboxMaxId, top: dialog.topMessage });
      }
    }
  }
  return { pending: [...pending.values()], discussions };
}

/** @param {Forum} forum @param {Api.TypeInputPeer} peer @param {Invoke} invoke */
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
      messageDate(result.messages.find(m => m.id === last.topMessage));
    next.push(forum);
  }
  return next;
}
