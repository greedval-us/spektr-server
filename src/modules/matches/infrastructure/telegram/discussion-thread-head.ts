import { type Api, utils } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import { CursorGuard } from '../../domain/cursor-guard.ts';
import { currentAssociation } from './discussion-association.ts';
import { discussionRootId } from './discussion-origin.js';
import { processGroupPage } from './discussion-page.js';
import { isMissingPost, isVisitorRestriction } from './discussion-receipts.js';
import type { DiscussionOptions } from './types.ts';

// A channel-scoped read can identify recent replies before the historical
// sweep reaches a guest group. No thread result ever advances group history.
export async function sampleThread(options: DiscussionOptions, after: number, since: number) {
  const { channel, route, client, request, isActive, localProgress } = options;
  if (!localProgress || !route || !isActive() || !channel.hasLink || channel.left || !channel.broadcast ||
      channel.min || channel.noforwards || channel.bannedRights?.viewMessages || channel.accessHash == null) return;
  const { postId, groupId } = route;
  const channelId = utils.getPeerId(channel);
  options.onLinkedGroup?.(groupId);
  if (!isActive()) return;
  let rows;
  try {
    rows = await request(() => client.getMessages(utils.getInputPeer(channel), {
      replyTo: postId, limit: discussionSchedule.commentsPerPage, minId: after,
    }), 'messages.GetReplies');
  } catch (error) {
    if (isMissingPost(error)) return;
    if (isVisitorRestriction(error)) return null;
    throw error;
  }
  if (!isActive()) return;
  const page = [...rows].reverse();
  if (page.some(message => !message.peerId || utils.getPeerId(message.peerId) !== groupId)) return;
  new CursorGuard<Api.Message>(since, () => true).page(page, 0);
  const fresh = page.filter(m => m.id > after && m.date >= since);
  if (!fresh.length) return { topId: after };
  const linked = await currentAssociation(options, channelId);
  if (linked === null || !isActive()) return null;
  if (!linked || fresh.some(message => discussionRootId(message, groupId) !== linked.rootId)) return;
  const state = await options.store.open({groupId, channelId, userId:options.userId}, options.monitoringStartedAt);
  const start = Math.max(since, state.startedAt, options.monitoringStartedAt, channel.date ?? 0);
  const result = await processGroupPage(options, { page: fresh, peer: utils.getInputPeer(linked.group),
    linked, start, after: Math.max(after, state.cursor) });
  if (result && isActive()) return { topId:result.cursor };
}
