// @ts-check
/** @import { LoadRoot, FetchRoots } from './types.ts' */
/** @import { DiscussionOrigin } from '../../domain/message.ts' */
/** @typedef {DiscussionOrigin | null | typeof pendingDiscussionCheck} Origin */
import { Api, utils } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import { CommentWindow } from '../../domain/comment-window.ts';
import { discussionRootId, forwardedPost } from './discussion-origin.js';
import { ReplyRootLoader, threadKey } from './reply-root-loader.ts';
import { remember } from './discussion-cache.ts';
import { pendingDiscussionCheck, verifyReplyRoot } from './discussion-lookup.js';

export { pendingDiscussionCheck };

/** @param {Api.Message} message @param {Origin | undefined} origin @returns {Exclude<Origin, null> | undefined} */
function classify(message, origin) {
  if (!origin || origin === pendingDiscussionCheck) return origin ?? undefined;
  const candidate = forwardedPost(message, origin.channelId);
  if (!candidate) return origin;
  // An automatic forward is itself a post. A send-as forward needs the
  // channel scan to verify which message is the actual discussion root.
  if (!candidate.verified) {
    // Keep an expired origin so the delivery gate discards the reply.
    // An ambiguous forward cannot reopen that thread or become an ordinary message.
    return CommentWindow.expired(origin.postDate) ? origin : pendingDiscussionCheck;
  }
}

// One instance per account. Cache only identities, never Telegram messages.
export class DiscussionReplies {
  /** @type {Map<string, DiscussionOrigin | null>} */
  #threads = new Map();
  #loader = new ReplyRootLoader();

  /** @param {string} key @param {DiscussionOrigin | null} value */
  #remember(key, value) {
    remember(this.#threads, key, value, discussionSchedule.maxRecentThreads);
  }

  /** @param {DiscussionOrigin} origin */
  rememberThread = origin => this.#remember(threadKey(origin.discussionChatId, origin.rootId), origin);

  /** @param {Api.Message} message */
  liveOrigin = message => {
    if (!(message.peerId instanceof Api.PeerChannel)) return;
    const groupId = utils.getPeerId(message.peerId);
    const rootId = discussionRootId(message, groupId);
    if (rootId) return classify(message, this.#threads.get(threadKey(groupId, rootId)));
  };

  /** @param {Api.Message} message @param {string} groupId @param {LoadRoot} [loadRoot] @param {FetchRoots} [fetch] */
  resolve = async (message, groupId, loadRoot, fetch, preview = false) => {
    if (!(message.peerId instanceof Api.PeerChannel)) return;
    const rootId = discussionRootId(message, groupId);
    if (!rootId) return;
    // Only the caller's guarded page can prove access without membership.
    if (preview) {
      if (!loadRoot) return pendingDiscussionCheck;
      return classify(message, await verifyReplyRoot(await loadRoot(rootId), rootId, groupId, true));
    }
    const key = threadKey(groupId, rootId);
    if (this.#threads.has(key)) return classify(message, this.#threads.get(key));
    const chat = message.chat;
    if (chat && (('broadcast' in chat && chat.broadcast) || ('hasLink' in chat && !chat.min && chat.hasLink === false))) return;
    let origin = await this.#loader.load(groupId, rootId, loadRoot, fetch);
    if (origin === pendingDiscussionCheck && loadRoot?.recover && !this.#threads.has(key)) {
      const recovered = await loadRoot.recover(rootId);
      // An unlinked group can gain a channel later. Do not cache this negative result.
      if (recovered === null && !this.#threads.has(key)) return;
      if (recovered) origin = recovered;
    }
    // The channel scan may have learned more while the group request was queued.
    if (this.#threads.has(key)) return classify(message, this.#threads.get(key));
    if (origin !== pendingDiscussionCheck) this.#remember(key, origin);
    return classify(message, origin);
  };
}
