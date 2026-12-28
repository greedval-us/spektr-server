import { Api } from 'teleproto';
import { discussionSchedule } from '../../../../config/telegram.js';
import type { DiscussionOrigin } from '../../domain/message.ts';
import { remember } from './discussion-cache.ts';
import { discussionRootId } from './discussion-origin.js';
import { threadKey } from './reply-root-loader.ts';

type Proof = { root: string; origin: DiscussionOrigin | null; expires: number };

// Per account. A reply can refer to another reply without repeating the top ID.
// Keep only a reference to the original proof, never the message or a new lease.
export class ThreadProofs {
  readonly #roots = new Map<string, Proof>();
  readonly #replies = new Map<string, Proof>();

  get(key: string, message?: Api.Message) {
    // A top ID names the root itself. A known intermediate reply is never
    // a substitute for a conflicting or unavailable explicit root.
    const top = message?.replyTo instanceof Api.MessageReplyHeader && message.replyTo.replyToTopId;
    const proof = this.#roots.get(key) ?? (top ? undefined : this.#replies.get(key));
    if (!proof) return;
    if (proof.expires <= performance.now() || this.#roots.get(proof.root) !== proof) {
      this.forget(key);
      return;
    }
    return proof;
  }

  forget(key: string) {
    this.#roots.delete(key);
    this.#replies.delete(key);
  }

  confirm(root: string, origin: DiscussionOrigin | null) {
    const now = performance.now();
    const previous = this.#roots.get(root);
    // Replaying the same root for each comment would detach sibling references.
    // Keep their original deadline. Any change in protection invalidates them.
    const known = previous?.origin;
    if (previous && previous.expires > now && origin && known &&
        origin.channelId === known.channelId && origin.postId === known.postId &&
        origin.postDate === known.postDate && origin.protectedSource === known.protectedSource) return;
    const expires = now + discussionSchedule.linkLifetimeMs;
    remember(this.#roots, root, { root, origin, expires }, discussionSchedule.maxRecentThreads);
  }

  // Called only for readable, unrestricted member messages. A forwarded channel
  // copy must go through the root verifier even when it has no reply header.
  observe(message: Api.Message, groupId: string) {
    if (!(message.peerId instanceof Api.PeerChannel) || message.post || !(message.fromId instanceof Api.PeerUser)) return;
    const key = threadKey(groupId, message.id);
    if (!message.replyTo) {
      if (!this.get(key)) this.confirm(key, null);
      return;
    }
    const rootId = discussionRootId(message, groupId);
    if (!rootId) return;
    const proof = this.get(threadKey(groupId, rootId), message);
    if (proof) remember(this.#replies, key, proof, discussionSchedule.maxRecentThreads);
  }
}
