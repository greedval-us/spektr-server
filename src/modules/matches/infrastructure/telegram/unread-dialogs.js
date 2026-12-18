// @ts-check
/** @import { Forum, Unread, DiscussionDialog } from './types.ts' */
/** @import { Invoke } from '../../../../telegram/types.ts' */
import { safeError } from '../../../../telegram/group-errors.js';
import { dialogRange, historyKey } from '../../domain/history-position.ts';
import { Api, helpers, utils } from 'teleproto';
import { unreadSchedule } from '../../../../config/telegram.js';
import { dialogMembership, isGroup } from '../../../../telegram/dialog-membership.js';

/** @typedef {Api.messages.Dialogs | Api.messages.DialogsSlice} DialogPage */
/** @typedef {Map<string, Api.TypeChat | Api.User>} DialogEntities */
/** @typedef {{ offsetPeer: Api.TypeInputPeer, offsetId: number, offsetDate: number }} DialogCursor */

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
  let retried = false;
  while (true) {
    // Omitting folderId includes the main list and the archive.
    const read = () => invoke(new Api.messages.GetDialogs({
      ...cursor, excludePinned, limit: unreadSchedule.pageSize, hash: helpers.returnBigInt(0),
    }));
    const result = await read().catch(error => {
      // Retry only this read, through the same scheduler and sweep budget.
      if (retried || safeError(error).code !== 'DEADLINE_EXCEEDED') throw error;
      retried = true;
      return read();
    });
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

/** @param {Invoke} invoke @param {boolean} includeDiscussions @param {(id:string) => boolean} [canReadChat]
 * @param {import('../../ports/history.ts').Snapshot} [snapshot]
 * @param {import('./types.ts').HistoryOptions['health']} [health] */
export async function unreadDialogs(invoke, includeDiscussions, canReadChat = () => true, snapshot, health) {
  /** @type {Map<string, Forum | Unread>} */
  const pending = new Map();
  /** @type {Map<string, DiscussionDialog>} */
  const discussions = new Map();
  /** @type {Map<string, Api.Channel | Api.Chat>} */
  const readable = new Map();
  /** @type {Map<string, string>} */
  const versions = new Map();
  for await (const { dialogs, entities } of dialogPages(invoke)) {
    for (const dialog of dialogs) {
      if (!(dialog instanceof Api.Dialog)) continue;
      const id = utils.getPeerId(dialog.peer);
      const entity = entities.get(id);
      if (pending.has(id) || !isReadableGroup(entity)) continue;
      if (!canReadChat(id)) {
        health?.chat(id, 'paused');
        continue;
      }
      if (entity.noforwards) health?.chat(id, 'protected');
      if (!entity.noforwards) readable.set(id, entity);
      if (includeDiscussions && entity instanceof Api.Channel && entity.broadcast && entity.hasLink) {
        discussions.set(id, { entity, discussion: true });
      }
      const forum = 'forum' in entity && entity.forum;
      if (forum) {
        pending.set(id, { entity, topics: { seen: new Set(), offsetTopic: 0, offsetDate: 0, offsetId: 0 } });
      } else {
        const range = dialogRange(dialog, historyKey(id), snapshot);
        if (range) pending.set(id, { entity, ...range });
      }
      if (!entity.noforwards && entity instanceof Api.Channel && dialog.topMessage > 0 && (forum || !pending.has(id))) {
        versions.set(id, [entity.date, !!forum, !!entity.hasLink, dialog.topMessage, dialog.pts,
          dialog.unreadCount, dialog.readInboxMaxId].join(':'));
      }
      if (!entity.noforwards && !forum) health?.chat(id, pending.has(id) ? 'checking' : 'current');
    }
  }
  return { pending: [...pending.values()], discussions, readable, versions };
}

/** @param {Awaited<ReturnType<typeof unreadDialogs>>} dialogs
 * @param {import('../../domain/idle-checks.ts').IdleChecks} checks
 * @param {Set<string>} priority @param {import('./types.ts').HistoryOptions['health']} health */
export function planChecks(dialogs, checks, priority, health) {
  checks.begin(dialogs.versions, priority);
  let idleForums = 0, idleDiscussions = 0;
  dialogs.pending = dialogs.pending.filter(chat => {
    if (!chat.topics || chat.entity.noforwards) return true;
    const id = utils.getPeerId(chat.entity);
    if ((!health || health.reading(id) === 'current') && checks.skip(id)) {
      health?.retain(id);
      idleForums++;
      return false;
    }
    health?.chat(id, 'checking');
    return true;
  });
  for (const id of dialogs.discussions.keys()) {
    if (checks.skip(id)) {
      dialogs.discussions.delete(id);
      health?.comments(id, 'current');
      idleDiscussions++;
    } else health?.comments(id, 'lagging');
  }
  return { idleForums, idleDiscussions };
}

/** @param {Forum} forum @param {Api.TypeInputPeer} peer @param {Invoke} invoke @param {import('../../ports/history.ts').Snapshot} [snapshot] */
export async function unreadTopicPage(forum, peer, invoke, snapshot) {
  const { seen, offsetTopic, offsetDate, offsetId } = forum.topics;
  const result = await invoke(new Api.messages.GetForumTopics({ peer, offsetTopic, offsetDate, offsetId, limit: unreadSchedule.pageSize }));
  const next = [];
  for (const topic of result.topics) {
    if (seen.has(topic.id)) continue;
    seen.add(topic.id);
    if (topic instanceof Api.ForumTopic && !topic.short) {
      const range = dialogRange(topic, historyKey(utils.getPeerId(peer), topic.id), snapshot);
      if (range) next.push({ entity: forum.entity, joinedAt: forum.joinedAt, topicId: topic.id, ...range });
    }
  }
  // Short or incomplete topic lists cannot establish that a forum is quiet.
  forum.topics.idle = !offsetTopic && !next.length && seen.size === result.count &&
    result.topics.every(topic => topic instanceof Api.ForumTopic && !topic.short && topic.topMessage > 0);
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
