import { Api, utils } from 'teleproto';
import { discussionSchedule, unreadSchedule } from '../config/telegram.js';
import { discussionRootId, forwardedPost, resolveDiscussionRoot } from './discussion-origin.js';
import { excludesCapture } from './message-dto.js';

export const pendingDiscussionCheck = Symbol('pendingDiscussionCheck');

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
  #batches = new Map();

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

  // Coalesce live updates from the same event loop turn. History already
  // supplies a loader that reuses the current page and fetches older IDs once.
  async #load(groupId, rootId, fetch) {
    let batch = this.#batches.get(groupId);
    if (!batch || batch.ids.length >= unreadSchedule.pageSize) {
      batch = { ids: [] };
      this.#batches.set(groupId, batch);
      batch.work = new Promise(resolve => setImmediate(resolve)).then(async () => {
        if (this.#batches.get(groupId) === batch) this.#batches.delete(groupId);
        const messages = await fetch(batch.ids);
        return new Map(messages.filter(Boolean).map(m => [m.id, m]));
      });
    }
    batch.ids.push(rootId);
    return (await batch.work).get(rootId);
  }

  async #lookup(rootId, groupId, loadRoot, fetch) {
    const root = await (loadRoot ? loadRoot(rootId) : this.#load(groupId, rootId, fetch));
    if (!(root instanceof Api.Message) || root.id !== rootId || !root.peerId ||
        utils.getPeerId(root.peerId) !== groupId) return pendingDiscussionCheck;
    const group = root.chat;
    if (group instanceof Api.ChannelForbidden || group?.left || group?.deactivated || group?.bannedRights?.viewMessages) {
      return pendingDiscussionCheck;
    }
    if (!(root.fromId instanceof Api.PeerChannel)) return excludesCapture(root) ? pendingDiscussionCheck : null;
    const channelId = utils.getPeerId(root.fromId);
    if (channelId === groupId) return null;
    const forward = forwardedPost(root, channelId);
    if (!forward) return null;
    // Never query a possibly paused channel to disambiguate a legacy forward.
    if (!forward.verified) return pendingDiscussionCheck;
    const origin = await resolveDiscussionRoot(root, { rootId, groupId, channelId });
    const channel = root.sender;
    if (origin && (channel instanceof Api.ChannelForbidden || channel?.noforwards || channel?.bannedRights?.viewMessages)) {
      origin.protectedSource = true;
    }
    return origin;
  }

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
      const work = this.#lookup(rootId, groupId, loadRoot, fetch).finally(() => this.#pending.delete(key));
      this.#pending.set(key, work);
    }
    const origin = await this.#pending.get(key);
    // The channel scan may have learned more while the group request was queued.
    if (this.#threads.has(key)) return classify(message, this.#threads.get(key));
    if (origin !== pendingDiscussionCheck) this.#remember(key, origin);
    return classify(message, origin);
  };
}
