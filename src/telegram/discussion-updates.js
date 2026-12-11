import { Api, utils } from 'teleproto';
import { discussionSchedule } from '../config/telegram.js';
import { excludesCapture } from './message-dto.js';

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
      const reply = message.replyTo;
      if (!(message.peerId instanceof Api.PeerChannel) || !(reply instanceof Api.MessageReplyHeader) ||
          reply.forumTopic || reply.replyToScheduled || message.fwdFrom) return;
      const groupId = utils.getPeerId(message.peerId);
      if (reply.replyToPeerId && utils.getPeerId(reply.replyToPeerId) !== groupId) return;
      return threads.get(groupId + ':' + (reply.replyToTopId ?? reply.replyToMsgId));
    },
  };
}
