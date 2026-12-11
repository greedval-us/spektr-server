import { Api, utils } from 'teleproto';
import { createDiscussionResolver } from './discussion-origin.js';
import { scanDiscussionPosts } from './discussion-posts.js';
import { discussionSchedule } from '../config/telegram.js';
import { excludesCapture } from './message-dto.js';
import { acknowledgeDiscussion, isMissingPost, isVisitorRestriction } from './discussion-receipts.js';

const PAGE_SIZE = discussionSchedule.commentsPerPage;

async function linkedDiscussion({ channel, invoke, isActive }) {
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
  const protectedChat = Boolean(channel.noforwards || current?.noforwards || group?.noforwards);
  return { channelId, groupId, group, protectedChat };
}

async function readGroupPage({ client, request }, peer, start, cursor) {
  try {
    if (cursor === 0) {
      // Seek strictly before the boundary, including comments in the first monitored second.
      const [prior] = await request(() => client.getMessages(peer, { offsetDate: start, limit: 1 }));
      if (prior?.date < start) cursor = prior.id;
    }
    const page = await request(() => client.getMessages(peer, { reverse: true, minId: cursor, limit: PAGE_SIZE }));
    return { page, after: cursor };
  } catch (error) {
    if (!isVisitorRestriction(error)) throw error;
    return null;
  }
}

function createRootLoader({ client, request }, { page, peer, start }) {
  const pageById = new Map(page.map(message => [message.id, message]));
  // Resolve any older roots together; a busy group can contain many independent threads.
  let olderRoots;
  return async function loadRoot(id, cursor) {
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
  };
}

async function processGroupPage(options, context) {
  const { invoke, channel, isActive, processMessage, rememberRestrictedThread } = options;
  const { page, after, start, linked: { channelId, groupId, protectedChat } } = context;
  const findRoot = createRootLoader(options, context);
  let cursor = after;
  const loadRoot = id => findRoot(id, cursor);
  const resolve = createDiscussionResolver();
  const reads = new Map();
  const protectedPosts = new Set();
  async function verifyPost(postId, rootId) {
    try {
      const result = await invoke(new Api.messages.GetDiscussionMessage({ peer: utils.getInputPeer(channel), msgId: postId }));
      if (result.messages.some(excludesCapture) || result.chats?.some(chat => chat.noforwards)) protectedPosts.add(postId);
      const root = result.messages.at(-1);
      return root instanceof Api.Message && root.id === rootId && utils.getPeerId(root.peerId) === groupId;
    } catch (error) {
      // A deleted post or a closed comment section cannot confirm this group copy.
      if (isMissingPost(error)) return false;
      throw error;
    }
  }

  for (const message of page) {
    if (!isActive()) return;
    if (message.id <= cursor) continue;
    if (message instanceof Api.Message && message.date >= start) {
      const origin = await resolve({ message, channelId, groupId, loadRoot, verifyPost });
      if (origin) {
        if (!isActive()) return;
        if (protectedChat || origin.protectedSource || protectedPosts.has(Number(origin.postId))) {
          rememberRestrictedThread?.({ ...origin, protectedSource: true });
        } else if (!excludesCapture(message)) {
          await processMessage(message, origin);
        }
        reads.set(Number(origin.rootId), message.id);
      }
    }
    cursor = message.id;
  }
  return { cursor, reads };
}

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

export async function scanDiscussionFeed(options) {
  const { channel, store, userId, isActive } = options;
  const linked = await linkedDiscussion(options);
  if (!linked) return;
  const { channelId, groupId, group, protectedChat } = linked;
  options.onLinkedGroup?.(groupId);
  if (!isActive()) return;
  const readPosts = () => scanDiscussionPosts({ ...options, groupId, protectedChat });
  if (!group || group.min || group.accessHash == null) return readPosts();
  if (!group.megagroup) return;
  const key = { userId, channelId, groupId };
  const state = await store.open(key, options.monitoringStartedAt);
  const start = Math.max(state.startedAt, channel.date ?? 0);
  const peer = utils.getInputPeer(group);
  const batch = await readGroupPage(options, peer, start, state.cursor);
  if (!batch) return readPosts();
  const result = await processGroupPage(options, { ...batch, peer, start, linked });
  if (!result) return;
  // A failed write, lookup or read receipt leaves the page available for replay.
  await acknowledgePage(options, result.reads, peer, group);
  if (!isActive() || result.cursor <= state.cursor) return false;
  await store.advance({ ...key, cursor: result.cursor });
  return batch.page.length === PAGE_SIZE && batch.page[0].id > batch.after;
}
