/** @import { Inspection, TargetReference } from '../../domain/target.ts' */
import { Api, utils } from 'teleproto';
import { GroupOperationError, rpcErrorName, safeError } from '../../../../telegram/group-errors.js';
import { isGroup } from '../../../../telegram/dialog-membership.js';

/** @param {import('../../../../telegram/types.ts').Invoke} invoke
 * @returns {Pick<import('../../ports/accounts.ts').TelegramAccount, 'inspect' | 'join'>} */
export function createTargetMembership(invoke) {
  /** @param {TargetReference} target @returns {Promise<Inspection & {channel?: Api.InputChannel, paymentRequired?: boolean}>} */
  async function resolve({ kind, value }) {
    if (kind === 'invite_hash') {
      const invite = await invoke(new Api.messages.CheckChatInvite({ hash: value }));
      if (invite instanceof Api.ChatInvite) {
        return { status: 'not_joined', chatId: '', paymentRequired: Boolean(invite.subscriptionPricing && !invite.canRefulfillSubscription) };
      }
      if (isGroup(invite.chat)) {
        if (invite instanceof Api.ChatInviteAlready) return { status: 'joined', chatId: utils.getPeerId(invite.chat) };
        if (invite instanceof Api.ChatInvitePeek) return { status: 'not_joined', chatId: utils.getPeerId(invite.chat) };
      }
      throw new GroupOperationError('UNAVAILABLE');
    }
    if (kind !== 'username') throw new GroupOperationError('INVALID_ARGUMENT');
    const result = await invoke(new Api.contacts.ResolveUsername({ username: value }));
    if (!(result.peer instanceof Api.PeerChannel)) throw new GroupOperationError('FAILED_PRECONDITION', 'not_a_group');
    // Teleproto decodes each TL long as a separate BigInteger object.
    const channelId = result.peer.channelId.toString();
    const chat = result.chats.find(entity => (entity instanceof Api.Channel || entity instanceof Api.ChannelForbidden)
      && entity.id.toString() === channelId);
    if (chat instanceof Api.ChannelForbidden) throw new GroupOperationError('PERMISSION_DENIED');
    if (!(chat instanceof Api.Channel) || chat.min || chat.accessHash == null) throw new GroupOperationError('UNAVAILABLE');
    if (chat.monoforum) throw new GroupOperationError('FAILED_PRECONDITION', 'not_a_group');
    return {
      status: chat.left ? 'not_joined' : 'joined',
      chatId: utils.getPeerId(chat),
      channel: new Api.InputChannel({ channelId: chat.id, accessHash: chat.accessHash }),
    };
  }

  // Transport and RPC errors can contain the invite hash. Only expose classified failures.
  /** @param {TargetReference} target */
  async function lookup(target) {
    try {
      return await resolve(target);
    } catch (error) {
      throw safeError(error);
    }
  }

  /** @param {TargetReference} target */
  async function inspect(target) {
    const { status, chatId } = await lookup(target);
    return { status, chatId };
  }

  /** @param {TargetReference} target @param {() => Promise<boolean>} [beforeJoin]
   * @returns {ReturnType<import('../../ports/accounts.ts').TelegramAccount['join']>} */
  async function join(target, beforeJoin) {
    const { status, chatId, channel, paymentRequired } = await lookup(target);
    if (target.chatId && chatId && target.chatId !== chatId) throw new GroupOperationError('FAILED_PRECONDITION');
    if (status === 'joined') return { status, chatId, alreadyMember: true };
    if (paymentRequired) throw new GroupOperationError('FAILED_PRECONDITION', 'payment_required');
    if (beforeJoin && !await beforeJoin()) return { status: 'deferred' };
    const request = channel
      ? new Api.channels.JoinChannel({ channel })
      : new Api.messages.ImportChatInvite({ hash: target.value });
    let updates;
    let alreadyMember = false;
    try {
      updates = await invoke(request);
    } catch (error) {
      const name = rpcErrorName(error);
      if (name === 'INVITE_REQUEST_SENT') return { status: 'awaiting_approval', chatId };
      if (name !== 'USER_ALREADY_PARTICIPANT') throw safeError(error);
      alreadyMember = true;
    }
    if (chatId) return alreadyMember ? { status: 'joined', chatId, alreadyMember } : { status: 'joined', chatId };
    // A single-use invite may already be invalid by the time we receive its updates.
    /** @type {unknown[]} */
    const chats = updates && 'chats' in updates && Array.isArray(updates.chats) ? updates.chats : [];
    const joined = chats.filter(chat => isGroup(chat) && !chat.left && !('min' in chat && chat.min));
    if (joined.length === 1 && isGroup(joined[0])) return { status: 'joined', chatId: utils.getPeerId(joined[0]) };
    const result = await inspect(target);
    if (result.status !== 'joined') throw new GroupOperationError('UNAVAILABLE');
    return { status: result.status, chatId: result.chatId, ...(alreadyMember && { alreadyMember }) };
  }

  return { inspect, join };
}
