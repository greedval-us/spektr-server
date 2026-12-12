// @ts-check
/** @import { Discussion } from '../../domain/message.ts' */
import { Api, utils } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import { DiscussionReplies } from './discussion-replies.js';
import { remember } from './discussion-cache.ts';
import { excludesCapture } from './message-dto.js';

export { pendingDiscussionCheck } from './discussion-replies.js';

export function createDiscussionUpdates() {
  /** @type {Map<string, Api.Message | null>} */
  const posts = new Map();
  const replies = new DiscussionReplies();
  return {
    /** @param {Api.TypeMessage} post */
    postUpdated(post) {
      if (!post || !('post' in post) || !post.post || !post.replies?.comments || !(post.peerId instanceof Api.PeerChannel)) return false;
      const key = utils.getPeerId(post.peerId) + ':' + post.id;
      if (excludesCapture(post)) {
        // Preserve the restriction for cached discussion links without retaining the post.
        remember(posts, key, null, discussionSchedule.maxPendingPostUpdates);
        return false;
      }
      remember(posts, key, post, discussionSchedule.maxPendingPostUpdates);
      return true;
    },
    /** @param {Api.Channel} channel */
    hintedPosts(channel) {
      const id = utils.getPeerId(channel);
      return Array.from(posts.values()).filter(post => post !== null).filter(post => utils.getPeerId(post.peerId) === id);
    },
    /** @param {Discussion} [origin] */
    isProtectedSource(origin) {
      return Boolean(origin && (origin.protectedSource || posts.get(origin.channelId + ':' + origin.postId) === null));
    },
    rememberThread: replies.rememberThread,
    liveOrigin: replies.liveOrigin,
    resolveOrigin: replies.resolve,
  };
}
