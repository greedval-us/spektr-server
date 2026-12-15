import { Api, utils } from 'teleproto';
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
