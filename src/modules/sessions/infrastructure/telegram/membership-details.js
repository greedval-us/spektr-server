import { Api, utils } from 'teleproto';
import { dialogMembership } from '../../../../telegram/dialog-membership.js';
import { safeError } from '../../../../telegram/group-errors.js';

export async function readMembershipDetails(client, invoke, chatId) {
  try {
    const peer = utils.getPeer(BigInt(chatId));
    const channel = peer instanceof Api.PeerChannel;
    const request = channel
      ? new Api.channels.GetFullChannel({ channel: utils.getInputChannel(await client.getInputEntity(peer)) })
      : new Api.messages.GetFullChat({ chatId: peer.chatId });
    const { fullChat, chats } = await invoke(request);
    const entity = chats.find(item => (item instanceof Api.Channel || item instanceof Api.Chat) && utils.getPeerId(item) === chatId);
    const membership = dialogMembership(entity);
    if (!membership || !(fullChat instanceof (channel ? Api.ChannelFull : Api.ChatFull)) ||
        String(fullChat.id) !== String(entity.id)) throw new Error('Unexpected Telegram chat.');

    const details = { membership, description: fullChat.about };
    const count = fullChat.participantsCount ?? entity.participantsCount ?? fullChat.participants?.participants?.length;
    if (Number.isInteger(count) && count >= 0) details.participantCount = count;
    if (!entity.min) {
      details.role = entity.creator ? 'owner' : entity.adminRights ? 'admin' : 'member';
      details.forum = Boolean(entity.forum);
      details.verified = Boolean(entity.verified);
    }
    return details;
  } catch (error) {
    throw safeError(error);
  }
}
