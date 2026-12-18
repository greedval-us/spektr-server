// @ts-check
import { Api, utils } from 'teleproto';
import { forwardedPost, resolveDiscussionRoot } from './discussion-origin.js';
import { excludesCapture, isProtectedChat } from './message-dto.js';

export const pendingDiscussionCheck = Symbol('pendingDiscussionCheck');

// Missing access leaves a root unresolved. A verified ordinary message can be cached as null.
/** @param {unknown} root @param {number} rootId @param {string} groupId */
export async function verifyReplyRoot(root, rootId, groupId, preview = false) {
  if (!(root instanceof Api.Message) || root.id !== rootId || !root.peerId ||
      utils.getPeerId(root.peerId) !== groupId) return pendingDiscussionCheck;
  const group = root.chat;
  if (group && (group instanceof Api.ChannelForbidden || (!preview && 'left' in group && group.left) ||
      ('deactivated' in group && group.deactivated) || ('bannedRights' in group && group.bannedRights?.viewMessages))) {
    return pendingDiscussionCheck;
  }
  if (!(root.fromId instanceof Api.PeerChannel)) return excludesCapture(root) ? pendingDiscussionCheck : null;
  const channelId = utils.getPeerId(root.fromId);
  if (channelId === groupId) return null;
  const forward = forwardedPost(root, channelId);
  if (!forward) return null;
  // Never query a possibly paused channel to disambiguate a legacy forward.
  if (!forward.verified) return pendingDiscussionCheck;
  const origin = await resolveDiscussionRoot(root, { rootId, groupId, channelId });
  const channel = root.sender;
  if (origin && channel && (channel instanceof Api.ChannelForbidden || isProtectedChat(channel) ||
      ('bannedRights' in channel && channel.bannedRights?.viewMessages))) {
    origin.protectedSource = true;
  }
  return origin;
}
