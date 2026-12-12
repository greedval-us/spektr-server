import { Api, utils } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import { excludesCapture } from './message-dto.js';

function channelMatches(peer, markedId) {
  return peer instanceof Api.PeerChannel && utils.getPeerId(peer) === markedId;
}

function messageId(value) {
  return Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
}

export function discussionRootId(message, groupId) {
  const reply = message.replyTo;
  if (!(reply instanceof Api.MessageReplyHeader) || reply.forumTopic || reply.replyToScheduled ||
      (reply.replyToPeerId && !channelMatches(reply.replyToPeerId, groupId))) return null;
  const rootId = reply.replyToTopId ?? reply.replyToMsgId;
  return messageId(rootId) && rootId < message.id ? rootId : null;
}

export function forwardedPost(message, channelId) {
  const forward = message.fwdFrom;
  if (!forward || forward.imported || !channelMatches(message.fromId, channelId)) return null;
  // The group copy is sent by the linked channel. TDLib uses the saved-from pair
  // as its last forward source. fromId/channelPost inside fwdFrom describe the
  // original material, which may have been reposted from a different channel.
  if (forward.savedFromPeer != null || forward.savedFromMsgId != null) {
    if (!channelMatches(forward.savedFromPeer, channelId) || !messageId(forward.savedFromMsgId)) return null;
    return { postId: forward.savedFromMsgId, verified: true };
  }
  // A manual send-as forward can look identical without the last forward source.
  // GetDiscussionMessage must point back to this very group message.
  if (!channelMatches(forward.fromId, channelId) || !messageId(forward.channelPost)) return null;
  return { postId: forward.channelPost, verified: false };
}

async function autoForwardedPost(message, channelId, verifyPost) {
  const candidate = forwardedPost(message, channelId);
  if (!candidate) return null;
  if (candidate.verified || await verifyPost?.(candidate.postId, message.id) === true) return candidate.postId;
  return null;
}

export async function resolveDiscussionRoot(root, { rootId, groupId, channelId, verifyPost }) {
  if (!(root instanceof Api.Message) || root.id !== rootId || !channelMatches(root.peerId, groupId)) return null;
  const postId = await autoForwardedPost(root, channelId, verifyPost);
  if (!postId) return null;
  const origin = { channelId, postId: String(postId), discussionChatId: groupId, rootId: String(rootId) };
  if (excludesCapture(root)) origin.protectedSource = true;
  return origin;
}

export function createDiscussionResolver() {
  const roots = new Map();
  return async function resolve({ message, groupId, channelId, loadRoot, verifyPost }) {
    if (!(message instanceof Api.Message) || groupId === channelId || !channelMatches(message.peerId, groupId)) return null;
    const rootId = discussionRootId(message, groupId);
    if (!rootId || await autoForwardedPost(message, channelId, verifyPost)) return null;
    const key = `${groupId}:${channelId}:${rootId}`;
    if (roots.has(key)) return roots.get(key);

    const origin = await resolveDiscussionRoot(await loadRoot(rootId), { rootId, groupId, channelId, verifyPost });
    if (!origin) return null;
    if (roots.size >= discussionSchedule.maxCachedRoots) roots.delete(roots.keys().next().value);
    roots.set(key, origin);
    return origin;
  };
}
