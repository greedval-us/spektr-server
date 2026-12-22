// @ts-check
/** @import { Forum, Unread, DiscussionDialog } from './types.ts' */
/** @import { Invoke } from '../../../../telegram/types.ts' */
import { SweepReads, SweepTrace } from './sweep-reads.ts';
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

class DialogPagination {
  /** @type {DialogCursor} */
  cursor = { offsetPeer: new Api.InputPeerEmpty(), offsetId: 0, offsetDate: 0 };
  excludePinned = false;
  #total = 0;
  #unchangedPages = 0;
  stalled = false;
  /** @type {Map<string, {dialog: Api.Dialog, entity: Api.TypeChat | Api.User | undefined}>} */
  rows = new Map();
  /** @type {Set<string>} */
  #offsets = new Set();

  /** @param {DialogPage} page */
  accept(page) {
    const previousSize = this.rows.size;
    const entities = dialogEntities(page);
    for (const dialog of page.dialogs) {
      if (!(dialog instanceof Api.Dialog)) continue;
      const id = utils.getPeerId(dialog.peer);
      const previous = this.rows.get(id);
      if (!previous || dialog.topMessage >= previous.dialog.topMessage) {
        this.rows.set(id, { dialog, entity: entities.get(id) ?? previous?.entity });
      }
    }
    if (!(page instanceof Api.messages.DialogsSlice)) return false;
    // Pages can overlap. A smaller count after excluding pins is not a new total.
    this.#total = Math.max(this.#total, page.count);
    if (this.#total > 0 && this.rows.size === this.#total) return false;
    // A busy peer can keep changing topMessage without moving past this page.
    // Allow overlap (especially when dropping pins), then yield for a fresh sweep.
    this.#unchangedPages = this.rows.size === previousSize ? this.#unchangedPages + 1 : 0;
    const next = nextOffset(page, entities);
    if (next) {
      if (this.#offsets.has(next.key) || this.#unchangedPages >= 3) {
        this.stalled = true;
        return false;
      }
      this.#offsets.add(next.key);
      this.cursor = next.cursor;
    } else if (this.excludePinned) return false;
    // A pinned-only first page needs a second request from the beginning.
    this.excludePinned = true;
    return true;
  }
}

/** @param {Invoke} invoke @param {number} firstLimit */
async function readDialogIndex(invoke, firstLimit) {
  const pagination = new DialogPagination();
  let limit = firstLimit;
  while (true) {
    // Omitting folderId includes the main list and the archive.
    const page = await invoke(new Api.messages.GetDialogs({
      ...pagination.cursor, excludePinned: pagination.excludePinned, limit, hash: helpers.returnBigInt(0),
    }));
    if (!('dialogs' in page) || !page.dialogs.length || !pagination.accept(page)) return pagination;
    limit = unreadSchedule.pageSize;
  }
}

/** @param {unknown} entity @returns {entity is Api.Chat | Api.Channel} */
function isReadableGroup(entity) {
  return isGroup(entity) && dialogMembership(entity) !== null &&
    !('min' in entity && entity.min) && !('bannedRights' in entity && entity.bannedRights?.viewMessages);
}

/** @param {Invoke} invoke @param {boolean} includeDiscussions @param {(id:string) => boolean} [canReadChat]
 * @param {import('../../ports/history.ts').Snapshot} [snapshot]
 * @param {import('./types.ts').HistoryOptions['health']} [health] @param {SweepReads} [reads] */
export async function unreadDialogs(invoke, includeDiscussions, canReadChat = () => true, snapshot, health, reads = new SweepReads(new SweepTrace())) {
  /** @type {Map<string, Forum | Unread>} */
  const pending = new Map();
  /** @type {Map<string, DiscussionDialog>} */
  const discussions = new Map();
  /** @type {Map<string, Api.Channel | Api.Chat>} */
  const readable = new Map();
  /** @type {Map<string, string>} */
  const versions = new Map();
  // New arrivals can move above a failed offset. Restart with a fresh index.
  const { rows, stalled } = await reads.run('messages.GetDialogs', attempt => readDialogIndex(invoke,
    attempt === 1 ? unreadSchedule.pageSize : unreadSchedule.dialogRetryPageSize));
  for (const [id, { dialog, entity }] of rows) {
    if (!isReadableGroup(entity)) continue;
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
      pending.set(id, { entity, topics: { complete: new Map(), offsetTopic: 0, offsetDate: 0, offsetId: 0 } });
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
  return { pending: [...pending.values()], discussions, readable, versions, stalled };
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
  const { complete, offsetTopic, offsetDate, offsetId } = forum.topics;
  const result = await invoke(new Api.messages.GetForumTopics({ peer, offsetTopic, offsetDate, offsetId, limit: unreadSchedule.pageSize }));
  const next = [];
  for (const topic of result.topics) {
    // A short stub may be followed by the full topic on an overlapping page.
    if (complete.get(topic.id)) continue;
    const full = topic instanceof Api.ForumTopic && !topic.short;
    complete.set(topic.id, full);
    if (full) {
      const range = dialogRange(topic, historyKey(utils.getPeerId(peer), topic.id), snapshot);
      if (range) next.push({ entity: forum.entity, joinedAt: forum.joinedAt, topicId: topic.id, ...range });
    }
  }
  // Short or incomplete topic lists cannot establish that a forum is quiet.
  forum.topics.idle = !offsetTopic && !next.length && complete.size === result.count &&
    result.topics.every(topic => topic instanceof Api.ForumTopic && !topic.short && topic.topMessage > 0);
  const last = result.topics.findLast(t => t instanceof Api.ForumTopic);
  if (complete.size < result.count && last && last.id !== offsetTopic) {
    forum.topics.offsetTopic = last.id;
    forum.topics.offsetId = last.topMessage;
    forum.topics.offsetDate = result.orderByCreateDate ? last.date :
      messageDate(result.messages.find(m => m.id === last.topMessage));
    next.push(forum);
  }
  return next;
}
