// @ts-check
/** @import { ThreadOptions, ThreadPage, ThreadState } from './types.ts' */
/** @import { DiscussionKey, DiscussionState } from '../../ports/history.ts' */
/** @import { DiscussionPost } from './discussion-post.ts' */
import { CursorGuard } from '../../domain/cursor-guard.ts';
import { CommentWindow } from '../../domain/comment-window.ts';
import { Api, utils } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import { discussionAccess } from './discussion-lookup.js';
import { excludesCapture } from './message-dto.js';
import { readDiscussionRange } from './discussion-range.ts';
import { recoverThreads } from './thread-recovery.ts';
import { discussionPost } from './discussion-post.ts';
import { rpcErrorName } from '../../../../telegram/group-errors.js';
import { acknowledgeDiscussion, isMissingPost } from './discussion-receipts.js';

/** @param {(Api.Message | DiscussionPost)[]} candidates @param {DiscussionKey} key */
function discussionPosts(candidates, key) {
  /** @type {Map<number, DiscussionPost>} */
  const posts = new Map();
  for (const candidate of candidates) {
    const post = candidate instanceof Api.Message ? discussionPost(candidate) : candidate;
    if (post?.channelId === key.channelId && post.groupId === key.groupId) posts.set(post.id, post);
  }
  return posts;
}

/** @param {ThreadOptions} options @param {ThreadPage} page */
async function processThreadPage(options, { post, peer, since, root, origin, protectedThread, cursor }) {
  const { groupId, isActive, processMessage } = options;
  const batch = await readDiscussionRange(options, { peer, groupId, cursor, start: since, thread: post, top: post.maxId });
  let page = batch?.page;
  if (!page) {
    // A held post must not pin the rotation. Sample its head without a receipt or checkpoint.
    if (!options.localProgress || protectedThread || !isActive() || !CommentWindow.open(post.date)) return;
    const reader = options.forWork?.('fresh') ?? options;
    const rows = await reader.request(() => options.client.getMessages(peer, {
      replyTo: post.id, minId: cursor, limit: discussionSchedule.commentsPerPage,
    }), 'messages.GetReplies');
    page = [...rows].reverse();
    const guard = new CursorGuard(since, /** @param {Api.Message} m */ m => !!m.peerId && utils.getPeerId(m.peerId) === groupId);
    guard.page(page,0);
  }
  cursor = batch?.after ?? cursor;
  let readMaxId;
  for (const message of page) {
    if (!isActive()) return;
    if (message.id <= cursor || !message.peerId || utils.getPeerId(message.peerId) !== groupId) continue;
    if (message instanceof Api.Message && message.id !== root.id && message.date >= since &&
        CommentWindow.accepts(post.date, message.date)) {
      if (!protectedThread && !excludesCapture(message)) await processMessage(message, origin);
      readMaxId = message.id;
    }
    cursor = message.id;
  }
  return { cursor, readMaxId, resolve: batch?.resolve, deferred: !batch, full: page.length === discussionSchedule.commentsPerPage };
}

/** @param {ThreadOptions} options @param {DiscussionPost} post @param {ThreadState} thread */
async function scanPost(options, post, { key, state, peer, since, previous }) {
  const { store, channel, groupId, invoke, isActive, protectedChat, rememberRestrictedThread } = options;
  const thread = { ...key, postId: post.id };
  const cursor = Math.max(previous, state.cursor);
  function unavailable() {
    options.budget?.unavailable.add(key.channelId);
    options.budget?.cooldown.postpone(threadKey(groupId, post));
    return false;
  }
  if (post.maxId && post.maxId <= cursor) return false;
  try {
    const discussion = await invoke(new Api.messages.GetDiscussionMessage({ peer, msgId: post.id }));
    if (!isActive() || !CommentWindow.open(post.date)) return false;
    const root = discussion.messages.at(-1);
    if (!(root instanceof Api.Message) || !root.peerId || utils.getPeerId(root.peerId) !== groupId) return unavailable();
    const access = discussionAccess(discussion, key.channelId, groupId);
    if (access === 'not_readable') return unavailable();
    const protectedThread = protectedChat || channel.noforwards || post.protectedSource || access === 'protected';
    const origin = { channelId: key.channelId, postId: String(post.id), postDate: post.date,
      discussionChatId: groupId, rootId: String(root.id) };
    if (protectedThread) rememberRestrictedThread?.({ ...origin, protectedSource: true });
    const page = await processThreadPage(options, { post, peer, since, root, origin, protectedThread, cursor });
    if (!page || !isActive() || !CommentWindow.open(post.date)) return false;
    if (page.deferred) return 'held';
    const group = discussion.chats?.find(chat => chat instanceof Api.Channel && utils.getPeerId(chat) === groupId);
    if (!options.localProgress && page.readMaxId && group instanceof Api.Channel && !group.min && group.accessHash != null) {
      await acknowledgeDiscussion(invoke, { peer: utils.getInputPeer(group), msgId: root.id, readMaxId: page.readMaxId }, true);
    }
    if (!isActive() || page.cursor <= previous) return false;
    await store.advanceThread({ ...thread, cursor: page.cursor },previous);
    await page.resolve?.();
    return page.full;
  } catch (error) {
    if (isMissingPost(error) || rpcErrorName(error) === 'CHANNEL_PRIVATE') return unavailable();
    throw error;
  }
}

/** @param {string} groupId @param {DiscussionPost} post */
function threadKey(groupId, post) {
  return [groupId, post.channelId, post.id, post.maxId].join(':');
}

// A channel subscriber can sometimes open individual comment threads while the
// linked group's timeline is private. Telegram verifies each thread through the post.
/** @param {ThreadOptions} options @param {DiscussionState} [opened] */
export async function scanDiscussionPosts(options, opened) {
  const { channel, groupId, client, request, isActive, store, userId, getHintedPosts, monitoringStartedAt } = options;
  const key = { channelId: utils.getPeerId(channel), userId, groupId };
  const state = opened ?? await store.open(key, monitoringStartedAt);
  const { offsetId } = state;
  const peer = utils.getInputPeer(channel);
  const limit = discussionSchedule.postsPerPage;
  const recent = await request(() => client.getMessages(peer, { limit }), 'messages.GetHistory');
  const older = offsetId && !CommentWindow.expired(recent.at(-1)?.date)
    ? await request(() => client.getMessages(peer, { offsetId, limit }), 'messages.GetHistory') : recent;
  if (!isActive()) return false;
  const hints = getHintedPosts?.(channel) ?? [];
  const posts = discussionPosts([...hints, ...recent, ...older], key);
  const retries = await recoverThreads(options,posts);
  if (!isActive()) return false;
  for (const [id, post] of posts) if (!CommentWindow.open(post.date)) posts.delete(id);
  const cursors = await store.threadCursors({ ...key, postIds: [...posts.keys()] });
  const revisited = new Set([...hints, ...recent].map(post => post?.id));
  for (const id of retries) {
    revisited.add(id);
    const top = posts.get(id)?.maxId;
    const saved = Math.max(state.cursor,cursors.get(id) ?? 0);
    if (top && top <= saved) {
      await options.boundaries?.scope(['discussion',key.channelId,groupId,id].join(':'),state.startedAt,saved).resolve();
    }
  }
  const since = Math.max(state.startedAt, channel.date ?? 0, options.localProgress ? monitoringStartedAt : 0);
  let more = false;
  let holdRotation = false;
  const candidates = [...posts.values()].filter(post => {
    if (post.maxId && post.maxId <= Math.max(state.cursor, cursors.get(post.id) ?? 0)) return false;
    if (!options.budget || options.budget.cooldown.ready(threadKey(groupId, post))) return true;
    options.budget.unavailable.add(key.channelId);
    return false;
  });
  const last = await store.threadPosition?.(key);
  const split = candidates.findIndex(post => post.id === last) + 1;
  let lastChecked = 0;
  let checked = 0;
  const ordered = [...candidates.slice(split), ...candidates.slice(0, split)];
  ordered.sort((a,b) => Number(retries.has(b.id)) - Number(retries.has(a.id)));
  for (const post of ordered) {
    if (!CommentWindow.open(post.date)) continue;
    if (options.budget && (checked >= 8 || !options.budget.thread())) {
      if (lastChecked) await store.saveThreadPosition?.({ ...key, postId: lastChecked });
      options.budget.postpone(key.channelId);
      more = true;
      if (split + checked < candidates.length || (retries.size && ordered.slice(checked).some(p => !revisited.has(p.id)))) {
        holdRotation = true;
      }
      break;
    }
    lastChecked = post.id;
    checked++;
    if (!isActive()) return false;
    const previous = cursors.get(post.id) ?? 0;
    const outcome = await scanPost(options, post, { key, state, peer, since, previous });
    if (outcome === 'held') {
      options.budget?.unavailable.add(key.channelId);
      continue;
    }
    if (outcome) {
      more = true;
      // Recent and hinted posts are checked again regardless of the historical cursor.
      if (!revisited.has(post.id)) holdRotation = true;
    }
  }
  if (isActive() && !holdRotation) {
    const lastPost = older.at(-1);
    const next = older.length === limit && lastPost && !CommentWindow.expired(lastPost.date) ? lastPost.id : 0;
    if (next !== offsetId) await store.setRotation({ ...key, offsetId: next });
  }
  if (isActive() && !more && !options.protectedChat && !options.budget?.unavailable.has(key.channelId)) {
    if (posts.size) options.onCompleteGroup?.(groupId, checked);
    else options.budget?.unavailable.add(key.channelId);
  }
  return isActive() && more;
}
