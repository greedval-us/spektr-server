import { utils, type Api } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import { logEvent } from '../../../../shared/logger.ts';
import type { DiscussionOptions } from './types.ts';

type Range = {
  peer: Api.TypeInputPeer; groupId: string; start: number; cursor: number;
  thread?: { id: number; date: number };
};

// Both a linked timeline and the individual thread fallback use group message
// IDs, even though GetReplies is addressed to the original channel.
export async function readDiscussionRange({ client, request, budget, channel }: DiscussionOptions,
  { peer, groupId, start, cursor, thread }: Range) {
  const limit = discussionSchedule.commentsPerPage;
  const method = thread ? 'messages.GetReplies' : 'messages.GetHistory';
  const topic = thread ? { replyTo: thread.id } : {};
  const belongs = (message: Api.Message) => message.peerId && utils.getPeerId(message.peerId) === groupId;
  async function seek() {
    const [prior] = await request(() => client.getMessages(peer, { ...topic, offsetDate: start, limit: 1 }), method);
    return prior && belongs(prior) && prior.date > 0 && prior.date < start ? prior.id : 0;
  }
  const read = () => request(() => client.getMessages(peer, { ...topic, reverse: true, minId: cursor, limit }), method);
  if (!cursor && (!thread || thread.date < start)) cursor = await seek();
  let page = await read();
  if (page.length === limit && page.every(m => belongs(m) && m.date > 0 && m.date < start)) {
    const anchor = await seek();
    if (anchor > page[page.length - 1]!.id) {
      cursor = anchor;
      page = await read();
    } else {
      // Safe fallback: only commit the contiguous page we actually inspected.
      // Bound repeated failed seeks to one per source and sweep.
      budget?.postpone(utils.getPeerId(channel));
      logEvent('telegram.discussion.seek.unresolved');
    }
  }
  return { page, after: cursor };
}
