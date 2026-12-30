// @ts-check
/** @import { Forum, Unread, DiscussionDialog } from './types.ts' */
/** @import { Invoke } from '../../../../telegram/types.ts' */
import { SweepReads, SweepTrace } from './sweep-reads.ts';
import { dialogRange, historyKey } from '../../domain/history-position.ts';
import { readDialogIndex, messageDate } from './dialog-index.js';
import { Api, utils } from 'teleproto';
import { unreadSchedule } from '../../../../config/telegram.js';
import { dialogMembership, isGroup } from '../../../../telegram/dialog-membership.js';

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
  /** @type {Map<string, import('./discussion-post.ts').DiscussionHead>} */
  const discussionHeads = new Map();
  /** @type {Map<string, Api.Channel | Api.Chat>} */
  const readable = new Map();
  /** @type {Map<string, string>} */
  const versions = new Map();
  /** @type {Map<string,number>} */
  const tops = new Map();
  /** @type {Map<string,number>} */
  const discussionTops = new Map();
  // New arrivals can move above a failed offset. Restart with a fresh index.
  const { rows, stalled } = await reads.run('messages.GetDialogs', attempt => readDialogIndex(invoke,
    attempt === 1 ? unreadSchedule.pageSize : unreadSchedule.dialogRetryPageSize));
  for (const [id, { dialog, entity, topDate, head, skipThread }] of rows) {
    if (!isReadableGroup(entity)) continue;
    if (!canReadChat(id)) {
      health?.chat(id, 'paused');
      continue;
    }
    if (entity.noforwards) health?.chat(id, 'protected');
    if (!entity.noforwards) readable.set(id, entity);
    if (includeDiscussions && entity instanceof Api.Channel && entity.broadcast && entity.hasLink) {
      discussions.set(id, { entity, discussion: true });
      if (head && !entity.noforwards && canReadChat(head.groupId)) {
        const group = rows.get(head.groupId)?.entity;
        // A linked group need not be in this account's dialog list.
        if (!group || (isReadableGroup(group) && !group.noforwards)) discussionHeads.set(id, head);
      }
    }
    const forum = 'forum' in entity && entity.forum;
    if (forum) {
      pending.set(id, { entity, topics: { offsets: new Set(), complete: new Map(), offsetTopic: 0, offsetDate: 0, offsetId: 0 } });
    } else {
      tops.set(id, dialog.topMessage);
      if (!skipThread && discussions.has(id)) discussionTops.set(id, dialog.topMessage);
      const range = dialogRange(dialog, historyKey(id), snapshot);
      if (range) pending.set(id, { entity, ...range });
      if (snapshot && !entity.noforwards) health?.timeline?.(id, topDate, !!range);
    }
    if (!entity.noforwards && entity instanceof Api.Channel && dialog.topMessage > 0 && (forum || !pending.has(id))) {
      versions.set(id, [entity.date, String(entity.accessHash), !!entity.left, !!forum, !!entity.hasLink, dialog.topMessage, dialog.pts,
        dialog.unreadCount, dialog.readInboxMaxId].join(':'));
    }
    if (!entity.noforwards && !forum) health?.chat(id, pending.has(id) ? 'checking' : 'current');
  }
  return { pending: [...pending.values()], discussions, discussionHeads, readable, versions, tops, discussionTops, stalled };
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
    } else health?.comments(id, 'pending');
  }
  return { idleForums, idleDiscussions };
}

/** @param {Forum} forum @param {Api.TypeInputPeer} peer @param {Invoke} invoke @param {import('../../ports/history.ts').Snapshot} [snapshot] @param {() => void} [stalled] */
export async function unreadTopicPage(forum, peer, invoke, snapshot, stalled) {
  const { complete, offsetTopic, offsetDate, offsetId } = forum.topics;
  const result = await invoke(new Api.messages.GetForumTopics({ peer, offsetTopic, offsetDate, offsetId, limit: unreadSchedule.pageSize }));
  const topics = forum.topics;
  topics.count ??= result.count;
  const next = [];
  for (const topic of result.topics) {
    // A short stub may be followed by the full topic on an overlapping page.
    if (complete.get(topic.id)) {
      topics.changed = true;
      continue;
    }
    const full = topic instanceof Api.ForumTopic && !topic.short;
    complete.set(topic.id, full);
    if (full) {
      const range = dialogRange(topic, historyKey(utils.getPeerId(peer), topic.id), snapshot);
      if (range) next.push({ entity: forum.entity, joinedAt: forum.joinedAt, topicId: topic.id, ...range });
      else if (snapshot?.boundaries && topic.topMessage > 0) {
        const key = historyKey(utils.getPeerId(peer), topic.id);
        const saved = snapshot.cursors.get(key);
        if (saved !== undefined && saved >= topic.topMessage) {
          await snapshot.boundaries.scope('history:' + key, snapshot.startedAt, saved).resolve();
        }
      }
    }
  }
  // Only a complete, stable walk can back off. Pending work on the first
  // page must survive even when every topic on the final page is current.
  topics.changed ||= next.length > 0 || topics.count !== result.count ||
    result.topics.some(topic => !(topic instanceof Api.ForumTopic) || topic.short || !(topic.topMessage > 0));
  topics.idle = !topics.changed && complete.size === result.count;
  const last = result.topics.findLast(t => t instanceof Api.ForumTopic);
  if (complete.size < result.count && last) {
    const key = last.id + ':' + last.topMessage;
    if (forum.topics.offsets.has(key)) {
      stalled?.();
      return next;
    }
    forum.topics.offsets.add(key);
    forum.topics.offsetTopic = last.id;
    forum.topics.offsetId = last.topMessage;
    forum.topics.offsetDate = result.orderByCreateDate ? last.date :
      messageDate(result.messages.find(m => m.id === last.topMessage));
    next.push(forum);
  }
  return next;
}
