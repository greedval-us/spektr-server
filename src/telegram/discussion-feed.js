import { Api, utils } from 'teleproto';
import { createDiscussionResolver } from './discussion-origin.js';
import { scanDiscussionPosts } from './discussion-posts.js';
import { discussionSchedule } from '../config/telegram.js';

const PAGE_SIZE = discussionSchedule.commentsPerPage;
const visitorRestrictions = new Set(['CHANNEL_PRIVATE', 'USER_NOT_PARTICIPANT', 'CHAT_FORBIDDEN']);

export async function scanDiscussionFeed(options) {
  const { channel, client, invoke, request, isActive, processMessage, store, userId } = options;
  if (!isActive() || !(channel instanceof Api.Channel) || !channel.broadcast || !channel.hasLink ||
      channel.left || channel.min || channel.bannedRights?.viewMessages || channel.accessHash == null) return;

  const { fullChat, chats } = await invoke(new Api.channels.GetFullChannel({ channel: utils.getInputChannel(channel) }));
  if (!fullChat.linkedChatId || String(fullChat.id) !== String(channel.id) || !isActive()) return;
  const current = chats.find(chat => String(chat.id) === String(channel.id) &&
    (chat instanceof Api.Channel || chat instanceof Api.ChannelForbidden));
  if (current instanceof Api.ChannelForbidden || current?.left || current?.bannedRights?.viewMessages) return;

  const channelId = utils.getPeerId(channel);
  const groupId = utils.getPeerId(new Api.PeerChannel({ channelId: fullChat.linkedChatId }));
  const group = chats.find(chat => chat instanceof Api.Channel && String(chat.id) === String(fullChat.linkedChatId));
  if (group?.bannedRights?.viewMessages) return;
  const readPosts = () => scanDiscussionPosts({ ...options, groupId });
  if (!group || group.min || group.accessHash == null) return readPosts();
  if (!group.megagroup) return;
  const key = { userId, channelId, groupId };
  const state = await store.open(key, options.monitoringStartedAt);
  const start = Math.max(state.startedAt, channel.date ?? 0);
  const peer = utils.getInputPeer(group);
  let cursor = state.cursor;
  let page;
  try {
    if (cursor === 0) {
      // Seek strictly before the boundary, including comments in the first monitored second.
      const [prior] = await request(() => client.getMessages(peer, { offsetDate: start, limit: 1 }));
      if (prior?.date < start) cursor = prior.id;
    }
    page = await request(() => client.getMessages(peer, { reverse: true, minId: cursor, limit: PAGE_SIZE }));
  } catch (error) {
    if (!visitorRestrictions.has(error?.errorMessage)) throw error;
    return readPosts();
  }

  const after = cursor;
  const pageById = new Map(page.map(message => [message.id, message]));
  const resolve = createDiscussionResolver();
  const reads = new Map();
  async function verifyPost(postId, rootId) {
    try {
      const result = await invoke(new Api.messages.GetDiscussionMessage({ peer: utils.getInputPeer(channel), msgId: postId }));
      const root = result.messages.at(-1);
      return root instanceof Api.Message && root.id === rootId && utils.getPeerId(root.peerId) === groupId;
    } catch (error) {
      // A deleted post or a closed comment section cannot confirm this group copy.
      if (['MSG_ID_INVALID', 'TOPIC_ID_INVALID'].includes(error?.errorMessage)) return false;
      throw error;
    }
  }
  // Resolve any older roots together; a busy group can contain many independent threads.
  let olderRoots;
  async function loadRoot(id) {
    if (pageById.has(id)) return pageById.get(id);
    if (!olderRoots) {
      const ids = new Set();
      for (const message of page) {
        const root = message.replyTo?.replyToTopId ?? message.replyTo?.replyToMsgId;
        if (message.id > cursor && message.date >= start && root > 0 && !pageById.has(root)) ids.add(root);
      }
      const roots = await request(() => client.getMessages(peer, { ids: [...ids] }));
      olderRoots = new Map(roots.filter(Boolean).map(root => [root.id, root]));
    }
    return olderRoots.get(id);
  }

  for (const message of page) {
    if (!isActive()) return;
    if (message.id <= cursor) continue;
    if (message instanceof Api.Message && message.date >= start) {
      const origin = await resolve({ message, channelId, groupId, loadRoot, verifyPost });
      if (origin) {
        if (!isActive()) return;
        await processMessage(message, origin);
        reads.set(Number(origin.rootId), message.id);
      }
    }
    cursor = message.id;
  }
  // A failed write, lookup or read receipt leaves the page available for replay.
  for (const [msgId, readMaxId] of reads) {
    if (!isActive()) return;
    try {
      if (await invoke(new Api.messages.ReadDiscussion({ peer, msgId, readMaxId })) === false) {
        throw new Error('Telegram did not acknowledge the discussion thread.');
      }
    } catch (error) {
      // Telegram may expose comments to visitors without allowing a thread read receipt.
      if (['MSG_ID_INVALID', 'TOPIC_ID_INVALID'].includes(error?.errorMessage)) continue;
      if (!group.left || !visitorRestrictions.has(error?.errorMessage)) throw error;
    }
  }
  if (!isActive() || cursor <= state.cursor) return false;
  await store.advance({ ...key, cursor });
  return page.length === PAGE_SIZE && page[0].id > after;
}
