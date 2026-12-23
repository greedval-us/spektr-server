// @ts-check
/** @import { Discussion } from '../../domain/message.ts' */
import { Api, utils } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import { DiscussionReplies } from './discussion-replies.js';
import { discussionPost } from './discussion-post.ts';
import { remember } from './discussion-cache.ts';
import { excludesCapture } from './message-dto.js';

export { pendingDiscussionCheck } from './discussion-replies.js';

export function createDiscussionUpdates() {
  /** @type {Map<string, { hint: import('./discussion-post.ts').DiscussionPost | null, pts: number | undefined }>} */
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
      const hint = discussionPost(post);
      if (hint?.protectedSource ?? excludesCapture(post)) {
        // Preserve the restriction for cached discussion links without retaining the post.
        remember(posts, key, { hint: null, pts }, discussionSchedule.maxPendingPostUpdates);
        return false;
      }
      if (!hint) {
        if (previous?.hint) posts.delete(key);
        return false;
      }
      remember(posts, key, { hint, pts }, discussionSchedule.maxPendingPostUpdates);
      return true;
    },
    /** @param {Api.Channel} channel */
    hintedPosts(channel) {
      const id = utils.getPeerId(channel);
      const hints = [];
      for (const { hint: post } of posts.values()) if (post?.channelId === id) hints.push(post);
      return hints;
    },
    /** @param {Discussion} [origin] */
    isProtectedSource(origin) {
      return Boolean(origin && (origin.protectedSource || posts.get(origin.channelId + ':' + origin.postId)?.hint === null));
    },
    rememberThread: replies.rememberThread,
    liveOrigin: replies.liveOrigin,
    resolveOrigin: replies.resolve,
  };
}
