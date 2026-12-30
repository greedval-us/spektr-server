import { Api, utils } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import { CommentWindow } from '../../domain/comment-window.ts';
import { isTelegramMessageId } from '../../domain/message.ts';
import { discussionAccess } from './discussion-lookup.js';
import { createDiscussionResolver, resolveDiscussionRoot } from './discussion-origin.js';
import { isMissingPost, isVisitorRestriction } from './discussion-receipts.js';
import type { DiscussionOptions } from './types.ts';

// GetDiscussionMessage returns both the linked chat and its automatic copy.
// The saved ID is only a prediction. Never use a saved root or access hash.
export async function currentAssociation(options: DiscussionOptions, channelId: string) {
  const { channel, route, sweep, isActive, invoke } = options;
  const postId = route?.postId ?? options.discoveryPost;
  if (!sweep || !options.localProgress || channel.noforwards || !isTelegramMessageId(postId)) return;
  if (route) options.onLinkedGroup?.(route.groupId);
  if (!isActive()) return null;
  let result;
  try {
    result = await invoke(new Api.messages.GetDiscussionMessage({ peer: utils.getInputPeer(channel), msgId: postId }));
  } catch (error) {
    if (isMissingPost(error)) return;
    if (isVisitorRestriction(error)) return null;
    throw error;
  }
  const root = result.messages.at(-1);
  if (!(root instanceof Api.Message) || !(root.peerId instanceof Api.PeerChannel) || !isTelegramMessageId(root.id)) return;
  const groupId = route?.groupId ?? utils.getPeerId(root.peerId);
  if (groupId === channelId) return;
  if (!route) options.onLinkedGroup?.(groupId);
  if (!isActive() || discussionAccess(result, channelId, groupId) !== 'verified') return null;
  const current = result.chats.find(chat => chat instanceof Api.Channel && utils.getPeerId(chat) === channelId);
  const group = result.chats.find(chat => chat instanceof Api.Channel && utils.getPeerId(chat) === groupId);
  if (!(current instanceof Api.Channel) || current.min || !current.broadcast || !current.hasLink ||
      !(group instanceof Api.Channel) || group.min || !group.megagroup || !group.hasLink ||
      group.accessHash == null || group.forum || group.monoforum) return;
  if (current.left || current.accessHash == null || String(current.accessHash) !== String(channel.accessHash)) return null;
  const origin = await resolveDiscussionRoot(root, { channelId, groupId, rootId: root.id });
  if (!origin || origin.protectedSource || Number(origin.postId) !== postId || !CommentWindow.open(origin.postDate)) return;
  const linked = { channelId, groupId, group, protectedChat: false, rootId: root.id };
  sweep.links.set(channelId, { linked, expires: performance.now() + discussionSchedule.linkLifetimeMs,
    resolve: createDiscussionResolver(origin), protectedPosts: new Set() });
  return linked;
}
