// @ts-check
/** @import { DiscussionOptions, MessageReader } from './types.ts' */
/** @import { DiscussionState } from '../../ports/history.ts' */
import { Api, utils } from 'teleproto';
import { processGroupPage } from './discussion-page.js';
import { scanDiscussionPosts } from './discussion-posts.js';
import { discussionSchedule } from '../../../../config/telegram.js';
import { acknowledgeDiscussion, isMissingPost, isVisitorRestriction } from './discussion-receipts.js';

const PAGE_SIZE = discussionSchedule.commentsPerPage;

/** @param {DiscussionOptions} options */
async function linkedDiscussion({ channel, invoke, isActive }) {
  if (!isActive() || !(channel instanceof Api.Channel) || !channel.broadcast || !channel.hasLink ||
      channel.left || channel.min || channel.bannedRights?.viewMessages || channel.accessHash == null) return;

  const { fullChat, chats } = await invoke(new Api.channels.GetFullChannel({ channel: utils.getInputChannel(channel) }));
  if (!('linkedChatId' in fullChat) || !fullChat.linkedChatId || String(fullChat.id) !== String(channel.id) || !isActive()) return;
  const current = chats.find(/** @returns {chat is Api.Channel | Api.ChannelForbidden} */ chat => String(chat.id) === String(channel.id) &&
    (chat instanceof Api.Channel || chat instanceof Api.ChannelForbidden));
  if (current instanceof Api.ChannelForbidden || current?.left || current?.bannedRights?.viewMessages) return;

  const channelId = utils.getPeerId(channel);
  const groupId = utils.getPeerId(new Api.PeerChannel({ channelId: fullChat.linkedChatId }));
  const group = chats.find(/** @returns {chat is Api.Channel} */ chat =>
    chat instanceof Api.Channel && String(chat.id) === String(fullChat.linkedChatId));
  if (group?.bannedRights?.viewMessages) return;
  const protectedChat = Boolean(channel.noforwards || current?.noforwards || group?.noforwards);
  return { channelId, groupId, group, protectedChat };
}

/** @param {MessageReader} reader @param {Api.TypeInputPeer} peer @param {number} start @param {number} cursor */
async function readGroupPage({ client, request }, peer, start, cursor) {
  try {
    if (cursor === 0) {
      // Seek strictly before the boundary, including comments in the first monitored second.
      const [prior] = await request(() => client.getMessages(peer, { offsetDate: start, limit: 1 }), 'messages.GetHistory');
      if (prior && prior.date < start) cursor = prior.id;
    }
    const page = await request(() => client.getMessages(peer, { reverse: true, minId: cursor, limit: PAGE_SIZE }), 'messages.GetHistory');
    return { page, after: cursor };
  } catch (error) {
    if (!isVisitorRestriction(error)) throw error;
    return null;
  }
}

/** @param {DiscussionOptions} options @param {Map<number, number>} reads @param {Api.TypeInputPeer} peer @param {Api.Channel} group */
async function acknowledgePage({ invoke, isActive }, reads, peer, group) {
  for (const [msgId, readMaxId] of reads) {
    if (!isActive()) return;
    try {
      await acknowledgeDiscussion(invoke, { peer, msgId, readMaxId }, group.left);
    } catch (error) {
      if (!isMissingPost(error)) throw error;
    }
  }
}

/** @param {DiscussionOptions} options */
export async function scanDiscussionFeed(options) {
  const { channel, store, userId, isActive } = options;
  const linked = await linkedDiscussion(options);
  if (!linked) return;
  const { channelId, groupId, group, protectedChat } = linked;
  options.onLinkedGroup?.(groupId);
  if (!isActive()) return;
  /** @param {DiscussionState} [state] */
  const readPosts = state => scanDiscussionPosts({ ...options, groupId, protectedChat }, state);
  if (!group || group.min || group.accessHash == null) return readPosts();
  if (!group.megagroup) return;
  const key = { userId, channelId, groupId };
  const state = await store.open(key, options.monitoringStartedAt);
  const start = Math.max(state.startedAt, channel.date ?? 0, options.localProgress ? options.monitoringStartedAt : 0);
  const peer = utils.getInputPeer(group);
  const batch = await readGroupPage(options, peer, start, state.cursor);
  if (!batch) return readPosts(state);
  const result = await processGroupPage(options, { ...batch, peer, start, linked });
  if (!result) return;
  // A failed write, lookup or read receipt leaves the page available for replay.
  if (!options.localProgress) await acknowledgePage(options, result.reads, peer, group);
  if (!isActive()) return false;
  if (!batch.page.length && !protectedChat) options.onEmptyGroup?.(groupId);
  if (result.cursor <= state.cursor) return false;
  await store.advance({ ...key, cursor: result.cursor });
  return batch.page.length === PAGE_SIZE && (batch.page[0]?.id ?? 0) > batch.after;
}
