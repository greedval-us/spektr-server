// @ts-check
/** @import { VerifyPost, LoadRoot } from './types.ts' */
/** @import { DiscussionOrigin } from '../../domain/message.ts' */
import { Api, utils } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import { excludesCapture } from './message-dto.js';
import { remember } from './discussion-cache.ts';
import { isTelegramMessageId } from '../../domain/message.ts';
import { CommentWindow } from '../../domain/comment-window.ts';

/** @param {unknown} peer @param {string} markedId */
function channelMatches(peer, markedId) {
  return peer instanceof Api.PeerChannel && utils.getPeerId(peer) === markedId;
}

/** @param {Api.Message} message @param {string} groupId */
export function discussionRootId(message, groupId) {
  if (message.post || !channelMatches(message.peerId, groupId)) return null;
  const chat = message.chat;
  if (chat instanceof Api.Channel && (chat.broadcast || chat.forum || chat.monoforum)) return null;
  const reply = message.replyTo;
  if (!(reply instanceof Api.MessageReplyHeader) || reply.forumTopic || reply.replyToScheduled ||
      ('replyToEphemeral' in reply && reply.replyToEphemeral) ||
      (reply.replyToPeerId && !channelMatches(reply.replyToPeerId, groupId))) return null;
  const rootId = reply.replyToTopId ?? reply.replyToMsgId;
  return isTelegramMessageId(rootId) && rootId < message.id ? rootId : null;
}

/** @param {Api.Message} message @param {string} channelId */
export function forwardedPost(message, channelId) {
  const forward = message.fwdFrom;
  if (!forward || forward.imported || !channelMatches(message.fromId, channelId)) return null;
  // The group copy is sent by the linked channel. TDLib uses the saved-from pair
  // as its last forward source. fromId/channelPost inside fwdFrom describe the
  // original material, which may have been reposted from a different channel.
  if (forward.savedFromPeer != null || forward.savedFromMsgId != null) {
    if (!channelMatches(forward.savedFromPeer, channelId) || !isTelegramMessageId(forward.savedFromMsgId)) return null;
    return { postId: forward.savedFromMsgId, verified: true };
  }
  // A manual send-as forward can look identical without the last forward source.
  // GetDiscussionMessage must point back to this very group message.
  if (!channelMatches(forward.fromId, channelId) || !isTelegramMessageId(forward.channelPost)) return null;
  return { postId: forward.channelPost, verified: false };
}

/** @param {Api.Message} message @param {string} channelId @param {VerifyPost} [verifyPost] */
async function autoForwardedPost(message, channelId, verifyPost) {
  const candidate = forwardedPost(message, channelId);
  if (!candidate) return null;
  if (candidate.verified || await verifyPost?.(candidate.postId, message.id) === true) return candidate.postId;
  return null;
}

/** @param {unknown} root @param {{rootId:number, groupId:string, channelId:string, verifyPost?:VerifyPost | undefined}} options */
export async function resolveDiscussionRoot(root, { rootId, groupId, channelId, verifyPost }) {
  if (!(root instanceof Api.Message) || root.post || root.id !== rootId || !channelMatches(root.peerId, groupId)) return null;
  const postId = await autoForwardedPost(root, channelId, verifyPost);
  if (!postId) return null;
  // For a repost the original forward date belongs to a different publication.
  // The automatic group copy dates the linked post in that case.
  const forward = root.fwdFrom;
  const postDate = forward && channelMatches(forward.fromId, channelId) && forward.channelPost === postId &&
    CommentWindow.validTimestamp(forward.date) ? forward.date : root.date;
  if (!CommentWindow.validTimestamp(postDate)) return null;
  /** @type {DiscussionOrigin} */
  const origin = { channelId, postId: String(postId), discussionChatId: groupId, rootId: String(rootId), postDate };
  if (excludesCapture(root)) origin.protectedSource = true;
  return origin;
}

/** @param {DiscussionOrigin} [initial] */
export function createDiscussionResolver(initial) {
  /** @type {Map<string, DiscussionOrigin>} */
  const roots = new Map();
  if (initial) roots.set([initial.discussionChatId, initial.channelId, initial.rootId].join(':'), initial);
  /** @param {{message:Api.Message, groupId:string, channelId:string, loadRoot:LoadRoot, verifyPost?:VerifyPost}} options */
  return async function resolve({ message, groupId, channelId, loadRoot, verifyPost }) {
    if (!(message instanceof Api.Message) || groupId === channelId || !channelMatches(message.peerId, groupId)) return null;
    const rootId = discussionRootId(message, groupId);
    if (!rootId || await autoForwardedPost(message, channelId, verifyPost)) return null;
    const key = `${groupId}:${channelId}:${rootId}`;
    if (roots.has(key)) return roots.get(key);

    const origin = await resolveDiscussionRoot(await loadRoot(rootId), { rootId, groupId, channelId, verifyPost });
    if (!origin) return null;
    remember(roots, key, origin, discussionSchedule.maxCachedRoots);
    return origin;
  };
}
