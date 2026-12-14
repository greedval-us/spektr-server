// @ts-check
/** @import { Invoke } from '../../../../telegram/types.ts' */
import { Api, utils } from 'teleproto';
import { dialogMembership } from '../../../../telegram/dialog-membership.js';

// null means Telegram has established that we may no longer read this chat.
// A confirmed member without a timestamp starts at Telegram's inbox cursor.
/** @param {Api.Channel | Api.Chat} entity @param {Api.TypeInputPeer} peer @param {Invoke} invoke */
export async function joinedAt(entity, peer, invoke) {
  if (entity instanceof Api.Channel) {
    // The date on a full joined Channel is the current user's join date.
    if (entity.date > 0) return entity.date;
    const { participant } = await invoke(new Api.channels.GetParticipant({
      channel: utils.getInputChannel(peer), participant: new Api.InputPeerSelf(),
    }));
    if (!participant || participant instanceof Api.ChannelParticipantLeft || ('left' in participant && participant.left) ||
        ('bannedRights' in participant && participant.bannedRights?.viewMessages)) return null;
    return 'date' in participant ? participant.date ?? 0 : 0;
  }
  if (entity.creator) return entity.date ?? 0;
  const { fullChat, users, chats } = await invoke(new Api.messages.GetFullChat({ chatId: entity.id }));
  const current = chats.find(chat => chat instanceof Api.Chat && String(chat.id) === String(entity.id));
  if (!dialogMembership(current) || !('participants' in fullChat)) return null;
  const members = fullChat.participants;
  if (members instanceof Api.ChatParticipantsForbidden) {
    return members.selfParticipant && 'date' in members.selfParticipant ? members.selfParticipant.date ?? 0 : 0;
  }
  const selfId = users.find(user => 'self' in user && user.self)?.id;
  const participant = members.participants?.find(p => String(p.userId) === String(selfId));
  if (!participant) return null;
  return 'date' in participant ? participant.date ?? 0 : 0;
}
