import { Api, utils } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import { discussionRootId, forwardedPost } from './discussion-origin.js';
import { DiscussionRootBatcher } from './discussion-root-batcher.ts';
import { verifyReplyRoot, pendingDiscussionCheck } from './discussion-lookup.js';

export { pendingDiscussionCheck };

function classify(message, origin) {
  if (!origin || origin === pendingDiscussionCheck) return origin ?? undefined;
  const candidate = forwardedPost(message, origin.channelId);
  if (!candidate) return origin;
  // An automatic forward is itself a post. A send-as forward needs the
  // channel scan to verify which message is the actual discussion root.
  if (!candidate.verified) return pendingDiscussionCheck;
}

// One instance per account. Cache only identities, never Telegram messages.
export class DiscussionReplies {
  #threads = new Map();
  #pending = new Map();
  #loader = new DiscussionRootBatcher();

  #remember(key, value) {
    this.#threads.delete(key);
    this.#threads.set(key, value);
    if (this.#threads.size > discussionSchedule.maxRecentThreads) this.#threads.delete(this.#threads.keys().next().value);
  }

  rememberThread = origin => this.#remember(origin.discussionChatId + ':' + origin.rootId, origin);

  liveOrigin = message => {
    if (!(message.peerId instanceof Api.PeerChannel)) return;
    const groupId = utils.getPeerId(message.peerId);
    const rootId = discussionRootId(message, groupId);
    if (rootId) return classify(message, this.#threads.get(groupId + ':' + rootId));
  };

  resolve = async (message, groupId, loadRoot, fetch) => {
    if (!(message.peerId instanceof Api.PeerChannel)) return;
    const rootId = discussionRootId(message, groupId);
    if (!rootId) return;
    const key = groupId + ':' + rootId;
    if (this.#threads.has(key)) return classify(message, this.#threads.get(key));
    const chat = message.chat;
    if (chat?.broadcast || (!chat?.min && chat?.hasLink === false)) return;
    if (!this.#pending.has(key)) {
      if (!loadRoot && !fetch) return pendingDiscussionCheck;
      const load = loadRoot ? loadRoot(rootId) : this.#loader.load(groupId, rootId, fetch);
      const work = Promise.resolve(load).then(root => verifyReplyRoot(root, rootId, groupId))
        .finally(() => this.#pending.delete(key));
      this.#pending.set(key, work);
    }
    const origin = await this.#pending.get(key);
    // The channel scan may have learned more while the group request was queued.
    if (this.#threads.has(key)) return classify(message, this.#threads.get(key));
    if (origin !== pendingDiscussionCheck) this.#remember(key, origin);
    return classify(message, origin);
  };
}
