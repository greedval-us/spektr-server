import { utils } from 'teleproto';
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
  if (!missing.length) return priority;
  const rows = await request(() => client.getMessages(utils.getInputPeer(channel),{ids:missing}), 'channels.GetMessages');
  if (!isActive()) return priority;
  for (const message of rows) {
    if (!message || !missing.includes(message.id)) continue;
    const post = discussionPost(message);
    if (post?.channelId === channelId && post.groupId === groupId) posts.set(post.id,post);
  }
  for (const row of due) {
    if (posts.has(Number(row.source.slice(prefix.length)))) continue;
    await boundaries.scope(row.source,row.start,row.cursor).defer('empty',row.upper);
  }
  return priority;
}
