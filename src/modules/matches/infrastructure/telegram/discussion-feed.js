// @ts-check
/** @import { DiscussionOptions } from './types.ts' */
/** @import { DiscussionState } from '../../ports/history.ts' */
import { readDiscussionRange } from './discussion-range.ts';
import { CommentWindow } from '../../domain/comment-window.ts';
import { collectRecent } from './recent-discussion.ts';
import { Api, utils } from 'teleproto';
import { processGroupPage } from './discussion-page.js';
import { createDiscussionResolver } from './discussion-origin.js';
import { safeError } from '../../../../telegram/group-errors.js';
import { scanDiscussionPosts } from './discussion-posts.js';
import { discussionSchedule } from '../../../../config/telegram.js';
import { acknowledgeDiscussion, isMissingPost, isVisitorRestriction } from './discussion-receipts.js';

const PAGE_SIZE = discussionSchedule.commentsPerPage;

/** @param {DiscussionOptions} options */
async function linkedDiscussion({ channel, invoke, isActive, sweep }) {
  if (!isActive() || !(channel instanceof Api.Channel) || !channel.broadcast || !channel.hasLink ||
      channel.left || channel.min || channel.bannedRights?.viewMessages || channel.accessHash == null) return;

  const channelId = utils.getPeerId(channel);
  const cached = sweep?.links.get(channelId);
  if (cached && cached.expires > performance.now() && !channel.noforwards) return cached.linked;
  sweep?.links.delete(channelId);
  const { fullChat, chats } = await invoke(new Api.channels.GetFullChannel({ channel: utils.getInputChannel(channel) }));
  if (!('linkedChatId' in fullChat) || !fullChat.linkedChatId || String(fullChat.id) !== String(channel.id) || !isActive()) return;
  const current = chats.find(/** @returns {chat is Api.Channel | Api.ChannelForbidden} */ chat => String(chat.id) === String(channel.id) &&
    (chat instanceof Api.Channel || chat instanceof Api.ChannelForbidden));
  if (current instanceof Api.ChannelForbidden || current?.left || current?.bannedRights?.viewMessages) return;

  const groupId = utils.getPeerId(new Api.PeerChannel({ channelId: fullChat.linkedChatId }));
  const group = chats.find(/** @returns {chat is Api.Channel} */ chat =>
    chat instanceof Api.Channel && String(chat.id) === String(fullChat.linkedChatId));
  if (group?.bannedRights?.viewMessages) return;
  const protectedChat = Boolean(channel.noforwards || current?.noforwards || group?.noforwards);
  const linked = { channelId, groupId, group, protectedChat };
  if (group?.megagroup && !group.min && !protectedChat) {
    sweep?.links.set(channelId, { linked, expires: performance.now() + discussionSchedule.linkLifetimeMs,
      resolve: createDiscussionResolver(), protectedPosts: new Set() });
  }
  return linked;
}

/** @param {DiscussionOptions} options @param {Map<number, number>} reads @param {Api.TypeInputPeer} peer @param {Api.Channel} group */
async function acknowledgePage({ invoke, isActive }, reads, peer, group) {
  for (const [msgId, readMaxId] of reads) {
    if (!isActive()) return;
    try {
      await acknowledgeDiscussion(invoke, { peer, msgId, readMaxId }, group.left);
    } catch (error) {
      if (!isMissingPost(error)) throw error;
    }
  }
}

/** @param {DiscussionOptions} options */
export async function scanDiscussionFeed(options) {
  const { channel, store, userId, isActive } = options;
  const linked = await linkedDiscussion(options);
  if (!linked) {
    if (isActive()) options.sweep?.progress.forget(utils.getPeerId(channel));
    return;
  }
  const { channelId, groupId, group, protectedChat } = linked;
  options.onLinkedGroup?.(groupId);
  if (!isActive()) return;
  /** @param {DiscussionState} [state] */
  const readPosts = state => {
    options.sweep?.progress.forget(channelId);
    options.sweep?.links.delete(channelId);
    if (options.recentOnly) return;
    return scanDiscussionPosts({ ...options, groupId, protectedChat }, state);
  };
  if (!group || group.min || group.accessHash == null) return readPosts();
  if (!group.megagroup) return;
  const key = { userId, channelId, groupId };
  const state = await store.open(key, options.monitoringStartedAt);
  const start = Math.max(state.startedAt, channel.date ?? 0, options.localProgress ? options.monitoringStartedAt : 0,
    CommentWindow.historyFloor());
  const peer = utils.getInputPeer(group);
  const sweep = options.localProgress ? options.sweep : undefined;
  /** @param {number} cursor */
  const recent = async cursor => {
    if (!sweep || protectedChat || sweep.sampled.has(channelId) ||
        (!options.recentOnly && (sweep.sampled.size >= discussionSchedule.recentChannels || (!options.hinted && !sweep.progress.due(channelId)))) ||
        (options.budget && !options.budget.available(true)) || !isActive()) return;
    sweep.sampled.add(channelId);
    await collectRecent(options, sweep.progress, { key, state, linked, peer, start, cursor });
  };
  let recentFailure;
  try {
    await recent(state.cursor);
  } catch (error) {
    if (isVisitorRestriction(error)) return readPosts(state);
    if (options.recentOnly || !isActive() || safeError(error).code === 'RESOURCE_EXHAUSTED') throw error;
    // A broken recent window must not permanently block sequential recovery.
    // Still report the failure after committing a single contiguous page.
    recentFailure = error;
  }
  if (options.recentOnly || !isActive()) return;
  let batch;
  const reader = options.hinted && sweep?.sampled.has(channelId)
    ? { ...options, ...options.forWork?.('recovery') } : options;
  try {
    batch = await readDiscussionRange(reader, { peer, groupId, start, cursor: state.cursor, top: state.recent?.top });
  } catch (error) {
    if (isVisitorRestriction(error)) return readPosts(state);
    throw error;
  }
  if (!batch) {
    if (!recentFailure) await recent(state.cursor);
    if (recentFailure) throw recentFailure;
    return true;
  }
  const result = await processGroupPage(reader, { ...batch, peer, start, linked });
  if (!result) return;
  // A failed write, lookup or read receipt leaves the page available for replay.
  if (!options.localProgress) await acknowledgePage(options, result.reads, peer, group);
  if (!isActive()) return false;
  if (!batch.page.length && !protectedChat) options.onEmptyGroup?.(groupId);
  const advanced = result.cursor > state.cursor;
  if (advanced) await store.advance({ ...key, cursor: result.cursor },state.cursor);
  await batch.resolve();
  const more = advanced && batch.page.length === PAGE_SIZE && (batch.page[0]?.id ?? 0) > batch.after;
  if (!more && !protectedChat && !recentFailure) options.onCompleteGroup?.(groupId, batch.page.length);
  if (protectedChat) sweep?.progress.forget(channelId);
  else {
    sweep?.progress.history(channelId, groupId, result.cursor, batch.page.at(-1)?.date ?? 0, more, result.latestCommentDate);
    if (more && !recentFailure) await recent(result.cursor);
  }
  if (recentFailure) throw recentFailure;
  return more;
}
