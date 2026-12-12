import { Api, utils } from 'teleproto';
import { forwardedPost, resolveDiscussionRoot } from './discussion-origin.js';
import { excludesCapture } from './message-dto.js';

export const pendingDiscussionCheck = Symbol('pendingDiscussionCheck');

// Missing access leaves a root unresolved. A verified ordinary message can be cached as null.
export async function verifyReplyRoot(root, rootId, groupId) {
  if (!(root instanceof Api.Message) || root.id !== rootId || !root.peerId ||
      utils.getPeerId(root.peerId) !== groupId) return pendingDiscussionCheck;
  const group = root.chat;
  if (group instanceof Api.ChannelForbidden || group?.left || group?.deactivated || group?.bannedRights?.viewMessages) {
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
  if (origin && (channel instanceof Api.ChannelForbidden || channel?.noforwards || channel?.bannedRights?.viewMessages)) {
    origin.protectedSource = true;
  }
  return origin;
}
