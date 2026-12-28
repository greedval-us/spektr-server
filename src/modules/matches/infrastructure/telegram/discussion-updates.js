// @ts-check
/** @import { DiscussionOrigin } from '../../domain/message.ts' */
import { Api, utils } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import { DiscussionReplies } from './discussion-replies.js';
import { CommentWindow } from '../../domain/comment-window.ts';
import { discussionPost } from './discussion-post.ts';
import { remember } from './discussion-cache.ts';
import { excludesCapture } from './message-dto.js';

export { pendingDiscussionCheck } from './discussion-replies.js';

export function createDiscussionUpdates() {
  /** @type {Map<string, { hint: import('./discussion-post.ts').DiscussionPost | undefined, restricted: boolean, pts: number | undefined }>} */
  const posts = new Map();
  const replies = new DiscussionReplies();
  /** @type {Set<string>} */
  const changed = new Set();
  return {
    changed,
    /** @param {Api.TypeMessage} post @param {number} [pts] */
    postUpdated(post, pts) {
      if (!(post instanceof Api.Message) || !post.post || !(post.peerId instanceof Api.PeerChannel)) return false;
      const key = utils.getPeerId(post.peerId) + ':' + post.id;
      const previous = posts.get(key);
      if (pts && previous?.pts && pts <= previous.pts) return false;
      const candidate = discussionPost(post);
      const restricted = candidate?.protectedSource ?? excludesCapture(post);
      const hint = !restricted && CommentWindow.open(candidate?.date) ? candidate : undefined;
      // Retain the last sequence even when comments close. An old update
      // must not restore a hint or lift a restriction on a cached thread.
      if (!hint && !restricted && !previous) return false;
      remember(posts, key, { hint, restricted: restricted || (!hint && !!previous?.restricted), pts: pts ?? previous?.pts },
        discussionSchedule.maxPendingPostUpdates);
      return !!hint;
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
    /** @param {DiscussionOrigin} [origin] */
    isProtectedSource(origin) {
      return Boolean(origin && (origin.protectedSource || posts.get(origin.channelId + ':' + origin.postId)?.restricted));
    },
    rememberThread: replies.rememberThread,
    observeMessage: replies.observe,
    watchDelivery: replies.watchDelivery,
    restrictedMessage: replies.restrict,
    accessChanged: replies.reset,
    liveOrigin: replies.liveOrigin,
    resolveOrigin: replies.resolve,
  };
}
