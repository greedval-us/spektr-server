import { Api, utils } from 'teleproto';
import { createDiscussionResolver, discussionRootId } from './discussion-origin.js';
import { excludesCapture } from './message-dto.js';
import { isMissingPost } from './discussion-receipts.js';

export function createRootLoader({ client, request }, { page, peer, start }) {
  const groupId = utils.getPeerId(peer);
  const pageById = new Map(page.map(message => [message.id, message]));
  // Resolve any older roots together; a busy group can contain many independent threads.
  let olderRoots;
  return async function loadRoot(id, cursor) {
    if (pageById.has(id)) return pageById.get(id);
    if (!olderRoots) {
      const ids = new Set();
      for (const message of page) {
        const root = discussionRootId(message, groupId);
        if (message.id > cursor && message.date >= start && root > 0 && !pageById.has(root)) ids.add(root);
      }
      const roots = await request(() => client.getMessages(peer, { ids: [...ids] }));
      olderRoots = new Map(roots.filter(Boolean).map(root => [root.id, root]));
    }
    return olderRoots.get(id);
  };
}

export async function processGroupPage(options, context) {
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
