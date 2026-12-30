// @ts-check
/** @import { DiscussionOrigin } from '../../domain/message.ts' */
import { Api, utils } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import { DiscussionReplies } from './discussion-replies.js';
import { DiscussionSignals } from './discussion-signals.ts';
import { isTelegramMessageId } from '../../domain/message.ts';
import { CommentWindow } from '../../domain/comment-window.ts';
import { discussionPost } from './discussion-post.ts';
import { remember } from './discussion-cache.ts';
import { excludesCapture } from './message-dto.js';

export { pendingDiscussionCheck } from './discussion-replies.js';

export function createDiscussionUpdates() {
  /** @type {Map<string, { hint: import('./discussion-post.ts').DiscussionPost | undefined, restricted: boolean, pts: number | undefined }>} */
  const posts = new Map();
  const replies = new DiscussionReplies();
  const signals = new DiscussionSignals();
  /** @param {DiscussionOrigin} [origin] */
  function isProtectedSource(origin) {
    return Boolean(origin && (origin.protectedSource || posts.get(origin.channelId + ':' + origin.postId)?.restricted));
  }
  return {
    changed: signals.changed,
    observeDialogs: signals.observeDialogs,
    /** @param {string} id */
    markChanged(id) { signals.mark(id); },
    /** @param {Api.Message} message */
    newReply(message) {
      if (!message.replyTo || !isTelegramMessageId(message.id) || excludesCapture(message)) return;
      const origin = replies.liveOrigin(message);
      if (!origin || typeof origin !== 'object' || isProtectedSource(origin) ||
          !CommentWindow.accepts(origin.postDate, message.date)) return;
      const { channelId, discussionChatId, postId } = origin;
      const source = posts.get(channelId + ':' + postId);
      if (source && source.hint?.groupId !== discussionChatId) return;
      if (signals.live(channelId, discussionChatId, Number(postId), message.id)) return channelId;
    },
    /** @param {Api.TypeMessage} post @param {number} [pts] @param {boolean} [newPost] */
    postUpdated(post, pts, newPost = false) {
      if (!(post instanceof Api.Message) || !post.post || !(post.peerId instanceof Api.PeerChannel)) return false;
      const key = utils.getPeerId(post.peerId) + ':' + post.id;
      const previous = posts.get(key);
      if (pts !== undefined && previous?.pts && pts <= previous.pts) return false;
      if (pts === 0 && previous?.restricted) return false;
      const candidate = discussionPost(post);
      const restricted = candidate?.protectedSource ?? excludesCapture(post);
      const hint = !restricted && CommentWindow.open(candidate?.date) ? candidate : undefined;
      // Retain the last sequence even when comments close. An old update
      // must not restore a hint or lift a restriction on a cached thread.
      if (!hint && !restricted && !previous) return false;
      remember(posts, key, { hint, restricted: restricted || (!hint && !!previous?.restricted), pts: pts ?? previous?.pts },
        discussionSchedule.maxPendingPostUpdates);
      if (!hint) return false;
      const fresh = signals.live(hint.channelId, hint.groupId, hint.id,
        isTelegramMessageId(hint.maxId) ? hint.maxId : 0, post.replies?.replies);
      // Edits have independent sequence numbers. Recovery can repeat the
      // original new message with synthetic pts = 0 after a live notification.
      return fresh || (!newPost && pts !== 0);
    },
    /** @param {Api.Channel} channel */
    hintedPosts(channel) {
      const id = utils.getPeerId(channel);
      const hints = [];
      for (const { hint: post } of posts.values()) {
        if (post?.channelId === id && CommentWindow.open(post.date)) hints.push(post);
      }
      return hints;
    },
    isProtectedSource,
    rememberThread: replies.rememberThread,
    observeMessage: replies.observe,
    watchDelivery: replies.watchDelivery,
    restrictedMessage: replies.restrict,
    accessChanged() {
      replies.reset();
      signals.reset();
    },
    liveOrigin: replies.liveOrigin,
    resolveOrigin: replies.resolve,
  };
}
