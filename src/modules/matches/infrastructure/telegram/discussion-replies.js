// @ts-check
/** @import { LoadRoot, FetchRoots } from './types.ts' */
/** @import { DiscussionOrigin } from '../../domain/message.ts' */
/** @typedef {DiscussionOrigin | null | typeof pendingDiscussionCheck} Origin */
import { Api, utils } from 'teleproto';
import { CommentWindow } from '../../domain/comment-window.ts';
import { discussionRootId, forwardedPost } from './discussion-origin.js';
import { ReplyRootLoader, threadKey } from './reply-root-loader.ts';
import { ThreadProofs } from './thread-proofs.ts';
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
  #threads = new ThreadProofs();
  #loader = new ReplyRootLoader();
  /** @type {Map<string, {readers: number}>} */
  #checks = new Map();

  // A result obtained under old permissions must not reseed a new cache.
  reset = () => {
    this.#checks.clear();
    this.#threads = new ThreadProofs();
    this.#loader = new ReplyRootLoader();
  };

  /** @param {string} key */
  #watch(key) {
    const check = this.#checks.get(key) ?? { readers: 0 };
    this.#checks.set(key, check);
    check.readers++;
    const valid = () => this.#checks.get(key) === check;
    return {
      valid,
      release: () => {
        check.readers--;
        if (!check.readers && valid()) this.#checks.delete(key);
      },
    };
  }

  // Even a cache hit crosses an await. Keep the reply and its full ancestry
  // revocable until the caller is ready to read the body.
  /** @param {Api.Message} message @param {string} groupId */
  watchDelivery = (message, groupId) => {
    const id = discussionRootId(message, groupId);
    const keys = [threadKey(groupId, message.id)];
    if (id) {
      const key = threadKey(groupId, id);
      keys.push(key);
      const root = this.#threads.get(key, message)?.root;
      if (root && root !== key) keys.push(root);
    }
    const checks = keys.map(key => this.#watch(key));
    return {
      valid: () => checks.every(check => check.valid()),
      release: () => checks.forEach(check => check.release()),
    };
  };

  /** @param {Api.Message} message @param {string} groupId */
  observe = (message, groupId) => this.#threads.observe(message, groupId);

  /** @param {Api.Message} message */
  restrict = message => {
    if (!(message.peerId instanceof Api.PeerChannel || message.peerId instanceof Api.PeerChat)) return;
    const key = threadKey(utils.getPeerId(message.peerId), message.id);
    this.#threads.forget(key);
    if (this.#checks.delete(key)) this.#loader = new ReplyRootLoader();
  };

  /** @param {DiscussionOrigin} origin */
  rememberThread = origin => this.#threads.confirm(threadKey(origin.discussionChatId, origin.rootId), origin);

  /** @param {Api.Message} message */
  liveOrigin = message => {
    if (!(message.peerId instanceof Api.PeerChannel)) return;
    const groupId = utils.getPeerId(message.peerId);
    const rootId = discussionRootId(message, groupId);
    if (rootId) return classify(message, this.#threads.get(threadKey(groupId, rootId), message)?.origin);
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
    const current = () => this.#threads.get(key, message);
    const known = current();
    if (known) return classify(message, known.origin);
    const chat = message.chat;
    if (!loadRoot?.recover && chat instanceof Api.Channel && chat.megagroup && !chat.min && chat.hasLink === false &&
        message.replyTo instanceof Api.MessageReplyHeader && !message.replyTo.replyToTopId && !message.replyTo.replyToPeerId) return;
    const { valid, release } = this.#watch(key);
    try {
      let origin = await this.#loader.load(groupId, rootId, loadRoot, fetch);
      if (!valid()) return pendingDiscussionCheck;
      if (origin === pendingDiscussionCheck && loadRoot?.recover && !current()) {
        const recovered = await loadRoot.recover(rootId);
        if (!valid()) return pendingDiscussionCheck;
        // An unlinked group can gain a channel later. Do not cache this negative result.
        if (recovered === null && !current()) return;
        if (recovered) origin = recovered;
      }
      // The channel scan may have learned more while the group request was queued.
      const updated = current();
      if (updated) return classify(message, updated.origin);
      if (origin !== pendingDiscussionCheck) this.#threads.confirm(key, origin);
      return classify(message, origin);
    } finally {
      release();
    }
  };
}
