import { Api, utils } from 'teleproto';
import { GroupOperationError, safeError } from './group-errors.js';

export { safeError } from './group-errors.js';

function isGroup(chat) {
  return chat instanceof Api.Chat || chat instanceof Api.Channel;
}

export function dialogMembership(entity) {
  if (!isGroup(entity) || entity.left || entity.deactivated || entity.migratedTo || entity.monoforum) return null;
  const chatId = utils.getPeerId(entity);
  return {
    chatId, title: entity.title || chatId,
    username: entity.username || entity.usernames?.find(alias => alias.active)?.username || '',
    kind: entity instanceof Api.Channel && !entity.megagroup && !entity.gigagroup ? 'channel' : 'group',
  };
}

export async function readDialogMemberships(client, requireActive) {
  const memberships = new Map();
  try {
    requireActive();
    // With no folder or limit, Teleproto pages through both regular and archived dialogs.
    for await (const { entity } of client.iterDialogs({ ignoreMigrated: true, includeCommunities: true })) {
      requireActive();
      const membership = dialogMembership(entity);
      if (membership) memberships.set(membership.chatId, membership);
    }
    requireActive();
    return [...memberships.values()];
  } catch (error) {
    throw safeError(error);
  }
}

export function createTargetMembership(invoke) {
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
    if (!chat || chat.min || chat.accessHash == null) throw new GroupOperationError('UNAVAILABLE');
    if (chat.monoforum) throw new GroupOperationError('FAILED_PRECONDITION', 'not_a_group');
    return {
      status: chat.left ? 'not_joined' : 'joined',
      chatId: utils.getPeerId(chat),
      channel: new Api.InputChannel({ channelId: chat.id, accessHash: chat.accessHash }),
    };
  }

  // Transport and RPC errors can contain the invite hash. Only expose classified failures.
  async function lookup(target) {
    try {
      return await resolve(target);
    } catch (error) {
      throw safeError(error);
    }
  }

  async function inspect(target) {
    const { status, chatId } = await lookup(target);
    return { status, chatId };
  }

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
      if (error?.errorMessage === 'INVITE_REQUEST_SENT') return { status: 'awaiting_approval', chatId };
      if (error?.errorMessage !== 'USER_ALREADY_PARTICIPANT') throw safeError(error);
      alreadyMember = true;
    }
    if (chatId) return alreadyMember ? { status: 'joined', chatId, alreadyMember } : { status: 'joined', chatId };
    // A single-use invite may already be invalid by the time we receive its updates.
    const joined = updates?.chats?.filter(chat => isGroup(chat) && !chat.left && !chat.min);
    if (joined?.length === 1) return { status: 'joined', chatId: utils.getPeerId(joined[0]) };
    const result = await inspect(target);
    if (result.status !== 'joined') throw new GroupOperationError('UNAVAILABLE');
    return alreadyMember ? { ...result, alreadyMember } : result;
  }

  return { inspect, join };
}
