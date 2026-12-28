// @ts-check
import { Api, utils } from 'teleproto';
import { discussionRootId, forwardedPost, resolveDiscussionRoot } from './discussion-origin.js';
import { excludesCapture, isProtectedChat } from './message-dto.js';

export const pendingDiscussionCheck = Symbol('pendingDiscussionCheck');

// The response also lists unrelated chats. Only the post's channel and its
// discussion group can deny access to this thread. A channel subscriber may
// legitimately read an individual thread without joining the linked group.
/** @param {Api.messages.DiscussionMessage} result @param {string} channelId
 * @param {string} groupId @param {boolean} [member] */
export function discussionAccess(result, channelId, groupId, member = false) {
  let protectedContent = result.messages.some(excludesCapture);
  for (const chat of result.chats ?? []) {
    if (!(chat instanceof Api.Channel || chat instanceof Api.ChannelForbidden)) continue;
    const id = utils.getPeerId(chat);
    if (id !== channelId && id !== groupId) continue;
    if (chat instanceof Api.ChannelForbidden || chat.bannedRights?.viewMessages || (member && chat.left)) return 'not_readable';
    protectedContent ||= isProtectedChat(chat);
  }
  return protectedContent ? 'protected' : 'verified';
}

// Missing access leaves a root unresolved. A verified ordinary message can be cached as null.
/** @param {unknown} root @param {number} rootId @param {string} groupId
 * @param {boolean} [preview] @param {import('./types.ts').VerifyPost} [verifyPost] */
export async function verifyReplyRoot(root, rootId, groupId, preview = false, verifyPost) {
  if (!(root instanceof Api.Message) || root.post || root.id !== rootId || !(root.peerId instanceof Api.PeerChannel) ||
      utils.getPeerId(root.peerId) !== groupId) return pendingDiscussionCheck;
  const group = root.chat;
  if (group && (!(group instanceof Api.Channel) || utils.getPeerId(group) !== groupId ||
      (!preview && group.left) || group.bannedRights?.viewMessages)) {
    return pendingDiscussionCheck;
  }
  // An intermediate reply is not proof that the whole thread is ordinary.
  const ordinary = excludesCapture(root) || discussionRootId(root, groupId) ? pendingDiscussionCheck : null;
  if (!(root.fromId instanceof Api.PeerChannel)) return ordinary;
  const channelId = utils.getPeerId(root.fromId);
  if (channelId === groupId) return ordinary;
  const forward = forwardedPost(root, channelId);
  if (!forward) return root.fwdFrom && !root.fwdFrom.imported ? pendingDiscussionCheck : ordinary;
  // Only a guarded member retry can supply a legacy post verifier.
  if (!forward.verified && !verifyPost) return pendingDiscussionCheck;
  const origin = await resolveDiscussionRoot(root, { rootId, groupId, channelId, verifyPost });
  if (!origin) return pendingDiscussionCheck;
  const channel = root.sender;
  // Missing or inconsistent access evidence can change on the next lookup.
  // Only an explicit content restriction justifies suppressing delivery.
  if (channel && (!(channel instanceof Api.Channel) || utils.getPeerId(channel) !== channelId ||
      channel.bannedRights?.viewMessages)) return pendingDiscussionCheck;
  if (isProtectedChat(channel)) origin.protectedSource = true;
  return origin;
}
