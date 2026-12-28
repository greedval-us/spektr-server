import { Api, utils } from 'teleproto';
import type { ReplyInspection } from './reply-check.ts';
import type { Invoke } from '../../../../telegram/types.ts';
import { forwardedPost } from './discussion-origin.js';
import { discussionAccess, verifyReplyRoot, pendingDiscussionCheck } from './discussion-lookup.js';
import { isMissingPost } from './discussion-receipts.js';
import { excludesCapture } from './message-dto.js';
import { paused } from './history-access.ts';

type Entity = Api.Channel | Api.Chat;

// Only for member retries. Proofs and failures are shared within one sweep.
export class MemberReplyContext {
  readonly #unlinked = new WeakMap<Api.Channel, Promise<string>>();
  readonly #posts = new Map<string, { channel: Api.Channel; group: Api.Channel; result: Promise<string> }>();

  readonly #readable: ReadonlyMap<string, Entity>;
  readonly #canRead: (id: string) => boolean;

  constructor(readable: ReadonlyMap<string, Entity>, canRead: (id: string) => boolean) {
    this.#readable = readable;
    this.#canRead = canRead;
  }

  async recover(group: Entity, reply: Api.Message, rootId: number, root: Api.Message | undefined,
    check: ReplyInspection, invokeFor: (id: string) => Invoke) {
    if (!(group instanceof Api.Channel) || group.min || group.left || group.noforwards ||
        group.bannedRights?.viewMessages || !group.megagroup || group.accessHash == null) return;
    const groupId = utils.getPeerId(group);
    if (!root) {
      // Only direct replies with no indication of a linked discussion can be
      // ordinary when Telegram no longer returns the original message.
      if (group.hasLink || (reply.chat instanceof Api.Channel && reply.chat.hasLink) ||
          !(reply.replyTo instanceof Api.MessageReplyHeader) || reply.replyTo.replyToTopId ||
          reply.replyTo.replyToMsgId !== rootId || reply.replyTo.replyToPeerId) return;
      check.start('group');
      let proof = this.#unlinked.get(group);
      if (!proof) {
        proof = this.#confirmUnlinked(group, invokeFor(groupId));
        this.#unlinked.set(group, proof);
      }
      check.result = await proof;
      if (check.result === 'unlinked') return null;
      return;
    }
    if (!(root.fromId instanceof Api.PeerChannel) || excludesCapture(root)) return;
    const channelId = utils.getPeerId(root.fromId);
    const channel = this.#verificationSource(root, channelId, check);
    if (!channel) return;
    const origin = await verifyReplyRoot(root, rootId, groupId, false, async postId => {
      check.start('discussion');
      const key = [groupId, rootId, channelId, postId].join(':');
      let proof = this.#posts.get(key);
      if (proof?.channel !== channel || proof.group !== group) {
        proof = { channel, group, result: this.#confirmPost(channel, postId, groupId, rootId, invokeFor(channelId)) };
        this.#posts.set(key, proof);
      }
      check.result = await proof.result;
      if (!this.#canRead(channelId) || this.#readable.get(channelId) !== channel ||
          channel.left || channel.noforwards || channel.bannedRights?.viewMessages) throw paused;
      return check.result === 'verified';
    });
    if (origin && origin !== pendingDiscussionCheck) return origin;
  }

  // A stale dialog must not override a newer sender restriction on this copy.
  #verificationSource(root: Api.Message, channelId: string, check: ReplyInspection) {
    const candidate = forwardedPost(root, channelId);
    if (!candidate || check.result === 'wrong_peer') return;
    const sender = root.sender;
    if (sender && utils.getPeerId(sender) !== channelId) { check.result = 'wrong_peer'; return; }
    if (sender && (!(sender instanceof Api.Channel) || sender.bannedRights?.viewMessages)) {
      check.result = 'not_readable';
      return;
    }
    if (sender?.noforwards) { check.result = 'protected'; return; }
    if (candidate.verified) return;
    if (!this.#canRead(channelId)) { check.result = 'channel_paused'; return; }
    const channel = this.#readable.get(channelId);
    if (!(channel instanceof Api.Channel) || utils.getPeerId(channel) !== channelId ||
        !channel.broadcast || channel.min || channel.left || channel.accessHash == null || channel.bannedRights?.viewMessages) {
      check.result = 'channel_unavailable';
      return;
    }
    if (channel.noforwards) { check.result = 'protected'; return; }
    return channel;
  }

  async #confirmUnlinked(group: Api.Channel, invoke: Invoke) {
    const { fullChat, chats } = await invoke(new Api.channels.GetFullChannel({ channel: utils.getInputChannel(group) }));
    if (!(fullChat instanceof Api.ChannelFull) || String(fullChat.id) !== String(group.id)) return 'wrong_peer';
    if (fullChat.linkedChatId) return 'linked_group';
    return chats.some(chat => chat instanceof Api.Channel && String(chat.id) === String(group.id) &&
      chat.megagroup && !chat.min && !chat.left && !chat.noforwards && !chat.bannedRights?.viewMessages && chat.hasLink === false) ? 'unlinked' : 'group_unconfirmed';
  }

  async #confirmPost(channel: Api.Channel, postId: number, groupId: string, rootId: number, invoke: Invoke) {
    try {
      const result = await invoke(new Api.messages.GetDiscussionMessage({ peer: utils.getInputPeer(channel), msgId: postId }));
      const root = result.messages.at(-1);
      if (!(root instanceof Api.Message)) return 'post_missing';
      if (!root.peerId || utils.getPeerId(root.peerId) !== groupId) return 'wrong_peer';
      if (root.id !== rootId) return 'wrong_id';
      return discussionAccess(result, utils.getPeerId(channel), groupId, true);
    } catch (error) {
      if (isMissingPost(error)) return 'post_invalid';
      throw error;
    }
  }
}
