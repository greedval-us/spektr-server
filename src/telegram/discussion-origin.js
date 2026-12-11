import { Api, utils } from 'teleproto';
import { excludesCapture } from './message-dto.js';

const MAX_CACHED_ROOTS = 512;

function channelMatches(peer, markedId) {
  return peer instanceof Api.PeerChannel && utils.getPeerId(peer) === markedId;
}

function messageId(value) {
  return Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
}

async function autoForwardedPost(message, channelId, verifyPost) {
  const forward = message.fwdFrom;
  if (!forward || forward.imported || !channelMatches(message.fromId, channelId)) return null;
  // The group copy is sent by the linked channel. TDLib uses the saved-from pair
  // as its last forward source. fromId/channelPost inside fwdFrom describe the
  // original material, which may have been reposted from a different channel.
  if (forward.savedFromPeer != null || forward.savedFromMsgId != null) {
    if (!channelMatches(forward.savedFromPeer, channelId) || !messageId(forward.savedFromMsgId)) return null;
    return forward.savedFromMsgId;
  }
  // A manual send-as forward can look identical without the last forward source.
  // GetDiscussionMessage must point back to this very group message.
  if (!verifyPost || !channelMatches(forward.fromId, channelId) || !messageId(forward.channelPost)) return null;
  return await verifyPost(forward.channelPost, message.id) === true ? forward.channelPost : null;
}

export function createDiscussionResolver() {
  const roots = new Map();
  return async function resolve({ message, groupId, channelId, loadRoot, verifyPost }) {
    if (!(message instanceof Api.Message) || groupId === channelId || !channelMatches(message.peerId, groupId)) return null;
    const reply = message.replyTo;
    if (!(reply instanceof Api.MessageReplyHeader) || reply.forumTopic || reply.replyToScheduled ||
        (reply.replyToPeerId && !channelMatches(reply.replyToPeerId, groupId)) ||
        await autoForwardedPost(message, channelId, verifyPost)) return null;

    const rootId = reply.replyToTopId ?? reply.replyToMsgId;
    if (!messageId(rootId) || rootId >= message.id) return null;
    const key = `${groupId}:${channelId}:${rootId}`;
    if (roots.has(key)) return roots.get(key);

    const root = await loadRoot(rootId);
    if (!(root instanceof Api.Message) || root.id !== rootId || !channelMatches(root.peerId, groupId)) return null;
    const postId = await autoForwardedPost(root, channelId, verifyPost);
    if (!postId) return null;

    const origin = { channelId, postId: String(postId), discussionChatId: groupId, rootId: String(rootId) };
    if (excludesCapture(root)) origin.protectedSource = true;
    if (roots.size >= MAX_CACHED_ROOTS) roots.delete(roots.keys().next().value);
    roots.set(key, origin);
    return origin;
  };
}
