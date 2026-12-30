import { Api, utils } from 'teleproto';
import { CommentWindow } from '../../domain/comment-window.ts';
import { isTelegramMessageId } from '../../domain/message.ts';
import { isPositiveId } from '../../../../validation.js';
import { excludesCapture } from './message-dto.js';

// A Teleproto Message may retain its client, peer map, text and media.
// Thread discovery needs only these scalar fields, even for a live update.
export type DiscussionPost = Readonly<{
  id: number;
  date: number;
  channelId: string;
  groupId: string;
  maxId: number | undefined;
  protectedSource: boolean;
}>;

// GetDialogs also reports posts with no replies yet. Keep that baseline so
// the very first comment can be detected without another Telegram request.
export type DiscussionHead = Readonly<{
  id: number;
  date: number;
  groupId: string;
  count: number;
  maxId: number | undefined;
}>;

export function discussionHead(post: Api.TypeMessage | undefined): DiscussionHead | undefined {
  if (!(post instanceof Api.Message) || !post.post || !(post.peerId instanceof Api.PeerChannel) ||
      !isTelegramMessageId(post.id) || !CommentWindow.open(post.date) || excludesCapture(post)) return;
  const replies = post.replies;
  if (!replies?.comments || replies.channelId == null || !isPositiveId(String(replies.channelId)) ||
      !Number.isSafeInteger(replies.replies) || replies.replies < 0) return;
  return {
    id: post.id, date: post.date, count: replies.replies,
    groupId: utils.getPeerId(new Api.PeerChannel({ channelId: replies.channelId })),
    maxId: isTelegramMessageId(replies.maxId) ? replies.maxId : undefined,
  };
}

export function discussionPost(post: Api.Message): DiscussionPost | undefined {
  const { replies } = post;
  if (!post.post || !(post.peerId instanceof Api.PeerChannel) || !replies?.comments ||
      replies.channelId == null || !(replies.replies > 0)) return;
  return Object.freeze({
    id: post.id, date: post.date, channelId: utils.getPeerId(post.peerId),
    groupId: utils.getPeerId(new Api.PeerChannel({ channelId: replies.channelId })),
    maxId: replies.maxId, protectedSource: excludesCapture(post),
  });
}
