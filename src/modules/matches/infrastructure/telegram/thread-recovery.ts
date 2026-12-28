import { Api, utils } from 'teleproto';
import { CommentWindow } from '../../domain/comment-window.ts';
import type { DiscussionPost } from './discussion-post.ts';
import { discussionPost } from './discussion-post.ts';
import type { ThreadOptions } from './types.ts';
import { isTelegramMessageId } from '../../domain/message.ts';

// A held thread may no longer appear in the rotating history or in live updates.
// Retrieve its current root through the verified channel, with the normal access checks.
export async function recoverThreads(options: ThreadOptions, posts: Map<number,DiscussionPost>) {
  const { boundaries, channel, groupId, client, request, isActive } = options;
  const priority = new Set<number>();
  if (!boundaries || !isActive()) return priority;
  const channelId = utils.getPeerId(channel);
  const prefix = ['discussion',channelId,groupId,''].join(':');
  const due = boundaries.due().filter(row => row.source.startsWith(prefix) &&
    isTelegramMessageId(Number(row.source.slice(prefix.length)))).slice(0,2);
  const missing: number[] = [];
  for (const row of due) {
    const id = Number(row.source.slice(prefix.length));
    priority.add(id);
    if (!posts.has(id)) missing.push(id);
  }
  const rows = missing.length
    ? await request(() => client.getMessages(utils.getInputPeer(channel),{ids:missing}), 'channels.GetMessages') : [];
  if (!isActive()) return priority;
  const expired = new Set<number>();
  for (const message of rows) {
    if (!(message instanceof Api.Message) || !missing.includes(message.id) || !message.peerId ||
        utils.getPeerId(message.peerId) !== channelId || !message.post) continue;
    if (CommentWindow.expired(message.date)) expired.add(message.id);
    const post = discussionPost(message);
    if (post?.channelId === channelId && post.groupId === groupId) posts.set(post.id,post);
  }
  for (const row of due) {
    const id = Number(row.source.slice(prefix.length));
    const post = posts.get(id);
    const scope = boundaries.scope(row.source,row.start,row.cursor);
    if (expired.has(id) || CommentWindow.expired(post?.date)) {
      priority.delete(id);
      await scope.resolve();
    } else if (!post || !CommentWindow.open(post.date)) {
      priority.delete(id);
      await scope.defer(post ? 'invalid' : 'empty', row.upper);
    }
  }
  return priority;
}
