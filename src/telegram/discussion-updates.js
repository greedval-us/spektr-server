import { Api, utils } from 'teleproto';
import { discussionSchedule } from '../config/telegram.js';
import { discussionRootId, forwardedPost } from './discussion-origin.js';
import { excludesCapture } from './message-dto.js';

export const pendingDiscussionCheck = Symbol('pendingDiscussionCheck');

function remember(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

export function createDiscussionUpdates() {
  const posts = new Map();
  const threads = new Map();
  return {
    postUpdated(post) {
      if (!post?.post || !post.replies?.comments || !(post.peerId instanceof Api.PeerChannel)) return false;
      const key = utils.getPeerId(post.peerId) + ':' + post.id;
      if (excludesCapture(post)) {
        // Preserve the restriction for cached discussion links without retaining the post.
        remember(posts, key, null, discussionSchedule.maxPendingPostUpdates);
        return false;
      }
      remember(posts, key, post, discussionSchedule.maxPendingPostUpdates);
      return true;
    },
    hintedPosts(channel) {
      const id = utils.getPeerId(channel);
      return Array.from(posts.values()).filter(post => post && utils.getPeerId(post.peerId) === id);
    },
    isProtectedSource(origin) {
      return Boolean(origin && (origin.protectedSource || posts.get(origin.channelId + ':' + origin.postId) === null));
    },
    rememberThread(origin) {
      remember(threads, origin.discussionChatId + ':' + origin.rootId, origin, discussionSchedule.maxRecentThreads);
    },
    liveOrigin(message) {
      if (!(message.peerId instanceof Api.PeerChannel)) return;
      const groupId = utils.getPeerId(message.peerId);
      const rootId = discussionRootId(message, groupId);
      if (!rootId) return;
      const origin = threads.get(groupId + ':' + rootId);
      if (!origin) return;
      const candidate = forwardedPost(message, origin.channelId);
      if (!candidate) return origin;
      // A channel send-as forward needs a history RPC. Do not collect it as an
      // ordinary group message while the source of a known reply is ambiguous.
      if (!candidate.verified) return pendingDiscussionCheck;
    },
  };
}
