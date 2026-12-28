// @ts-check
/** @import { TelegramConnection, Invoke } from '../../../../telegram/types.ts' */
/** @import { MembershipDetails } from '../../../../../.cache/grpc/spektr/v1/MembershipDetails.js' */
import { Api, utils } from 'teleproto';
import { dialogMembership } from '../../../../telegram/dialog-membership.js';
import { safeError } from '../../../../telegram/group-errors.js';
import { tagPeerFailure } from '../../../../telegram/rpc-peer.ts';

/** @param {TelegramConnection} client @param {Invoke} invoke @param {Api.PeerChannel} peer */
async function channelDetails(client, invoke, peer) {
  const id = utils.getPeerId(peer);
  const input = await client.getInputEntity(peer);
  if (!(input instanceof Api.InputPeerChannel) || utils.getPeerId(input) !== id) {
    throw new Error('Unexpected Telegram channel.');
  }
  const request = new Api.channels.GetFullChannel({ channel: utils.getInputChannel(input) });
  try {
    return await invoke(request);
  } catch (error) {
    tagPeerFailure(client, request, error);
    throw error;
  }
}

/** @param {TelegramConnection} client @param {Invoke} invoke @param {string} chatId */
export async function readMembershipDetails(client, invoke, chatId) {
  try {
    /** @type {unknown} */
    const peer = utils.getPeer(BigInt(chatId));
    if (!(peer instanceof Api.PeerChat || peer instanceof Api.PeerChannel)) throw new Error('Unexpected Telegram peer.');
    const channel = peer instanceof Api.PeerChannel;
    const { fullChat, chats } = channel
      ? await channelDetails(client, invoke, peer)
      : await invoke(new Api.messages.GetFullChat({ chatId: peer.chatId }));
    const entity = chats.find(/** @returns {item is Api.Channel | Api.Chat} */ item =>
      (item instanceof Api.Channel || item instanceof Api.Chat) && utils.getPeerId(item) === chatId);
    if (!entity) throw new Error('Missing Telegram chat.');
    const membership = dialogMembership(entity);
    if (!membership || !(fullChat instanceof (channel ? Api.ChannelFull : Api.ChatFull)) ||
        String(fullChat.id) !== String(entity.id)) throw new Error('Unexpected Telegram chat.');

    /** @type {MembershipDetails & { membership: typeof membership }} */
    const details = { membership, description: fullChat.about };
    const participants = fullChat instanceof Api.ChatFull ? fullChat.participants : undefined;
    const count = (fullChat instanceof Api.ChannelFull ? fullChat.participantsCount : undefined) ??
      entity.participantsCount ?? (participants && 'participants' in participants ? participants.participants?.length : undefined);
    if (count != null && Number.isInteger(count) && count >= 0) details.participantCount = count;
    if (!('min' in entity && entity.min)) {
      details.role = entity.creator ? 'owner' : entity.adminRights ? 'admin' : 'member';
      details.forum = Boolean('forum' in entity && entity.forum);
      details.verified = Boolean('verified' in entity && entity.verified);
    }
    return details;
  } catch (error) {
    throw safeError(error);
  }
}
