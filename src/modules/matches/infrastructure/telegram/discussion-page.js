// @ts-check
/** @import { DiscussionOrigin } from '../../domain/message.ts' */
/** @import { GroupPage, MessageReader, DiscussionOptions, LinkedGroup } from './types.ts' */
import { Api, utils } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import { CommentWindow } from '../../domain/comment-window.ts';
import { createDiscussionResolver, discussionRootId } from './discussion-origin.js';
import { GroupOperationError } from '../../../../telegram/group-errors.js';
import { discussionAccess } from './discussion-lookup.js';
import { excludesCapture } from './message-dto.js';
import { isMissingPost } from './discussion-receipts.js';

/** @param {MessageReader} reader @param {GroupPage} group @param {ReadonlyMap<number,Api.Message | undefined>} [prefetched] */
export function createRootLoader({ client, request }, { page, peer, start }, prefetched) {
  const groupId = utils.getPeerId(peer);
  const pageById = new Map(page.map(message => [message.id, message]));
  // Resolve any older roots together; a busy group can contain many independent threads.
  /** @type {Promise<Map<number, Api.Message>> | undefined} */
  let olderRoots;
  /** @param {number} id @param {number} cursor */
  return async function loadRoot(id, cursor) {
    if (pageById.has(id)) return pageById.get(id);
    if (prefetched?.has(id)) return prefetched.get(id);
    if (!olderRoots) {
      /** @type {Set<number>} */
      const ids = new Set();
      for (const message of page) {
        if (excludesCapture(message)) continue;
        const root = discussionRootId(message, groupId);
        if (message.id > cursor && message.date >= start && root && !pageById.has(root) && !prefetched?.has(root)) ids.add(root);
      }
      // Share the failure too. Repeating a failed lookup per reply can stall
      // the whole sweep. The next page gets a fresh loader.
      olderRoots = ids.size
        ? Promise.resolve().then(() => request(() => client.getMessages(peer, { ids: [...ids] })))
          .then(roots => new Map(roots.filter(Boolean).map(root => [root.id, root])))
        : Promise.resolve(new Map());
    }
    return (await olderRoots).get(id);
  };
}

/** @param {DiscussionOptions} options @param {GroupPage & {after:number, linked: LinkedGroup}} context */
export async function processGroupPage(options, context) {
  const { invoke, channel, isActive, processMessage, rememberRestrictedThread } = options;
  const { page, after, peer, linked: { channelId, groupId, protectedChat } } = context;
  const start = Math.max(context.start, CommentWindow.firstSecond());
  const findRoot = createRootLoader(options, { page, peer, start });
  let cursor = after;
  /** @param {number} id */
  const loadRoot = id => findRoot(id, cursor);
  const cache = options.sweep?.links.get(channelId);
  const resolve = cache?.resolve ?? createDiscussionResolver();
  /** @type {Map<number, number>} */
  const reads = new Map();
  /** @type {Set<number>} */
  const protectedPosts = cache?.protectedPosts ?? new Set();
  /** @param {number} postId @param {number} rootId */
  async function verifyPost(postId, rootId) {
    try {
      const result = await invoke(new Api.messages.GetDiscussionMessage({ peer: utils.getInputPeer(channel), msgId: postId }));
      const root = result.messages.at(-1);
      if (!(root instanceof Api.Message) || root.id !== rootId || !root.peerId || utils.getPeerId(root.peerId) !== groupId) return false;
      const access = discussionAccess(result, channelId, groupId);
      if (access === 'not_readable') throw new GroupOperationError('PERMISSION_DENIED');
      if (access === 'protected') protectedPosts.add(postId);
      return true;
    } catch (error) {
      // A deleted post or a closed comment section cannot confirm this group copy.
      if (isMissingPost(error)) return false;
      throw error;
    }
  }

  // Complete all Telegram lookups before handing off any comment. A late
  // verification failure leaves this entire page eligible for another sweep.
  /** @type {Array<{message: Api.Message, origin: DiscussionOrigin}>} */
  const verified = [];
  for (const message of page) {
    if (!isActive()) return;
    if (message.id <= cursor) continue;
    if (message instanceof Api.Message && message.date >= start) {
      const origin = await resolve({ message, channelId, groupId, loadRoot, verifyPost });
      if (origin) verified.push({ message, origin });
    }
    cursor = message.id;
  }

  let latestCommentDate;
  // Only verified local deliveries can share the writer's next transaction.
  // Settle every launched write before retrying or releasing this page.
  for (let offset = 0; offset < verified.length;) {
    const width = options.localProgress
      ? options.localResources?.snapshot(verified.length - offset).deliveryWidth ?? discussionSchedule.localDeliveries : 1;
    const results = await Promise.allSettled(verified.slice(offset, offset + width).map(async ({ message, origin }) => {
      if (!isActive()) return false;
      if (!CommentWindow.accepts(origin.postDate, message.date)) return true;
      if (protectedChat || origin.protectedSource || protectedPosts.has(Number(origin.postId))) {
        rememberRestrictedThread?.({ ...origin, protectedSource: true });
      } else if (!excludesCapture(message)) {
        latestCommentDate = message.date;
        await processMessage(message, origin);
        options.onVerified?.(origin, message.id, message.date);
      }
      if (!options.localProgress) reads.set(Number(origin.rootId), message.id);
      return true;
    }));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    if (results.some(result => result.status === 'fulfilled' && !result.value) || !isActive()) return;
    offset += results.length;
  }
  return { cursor, reads, latestCommentDate };
}
