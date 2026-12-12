import { Api } from 'teleproto';
import { Raw } from 'teleproto/events';

const participantChanges = [Api.UpdateChatParticipant, Api.UpdateChannelParticipant,
  Api.UpdateChatParticipantAdd, Api.UpdateChatParticipantDelete];

function affectsAccount(update, userId) {
  // These updates carry a chat ID only. The dialog list confirms actual membership.
  if (update instanceof Api.UpdateChannel || update instanceof Api.UpdateChat) return true;
  if (participantChanges.some(Type => update instanceof Type)) return String(update.userId) === userId;

  const message = update.message;
  if (!(message instanceof Api.MessageService)) return false;
  const { action, fromId } = message;
  if (action instanceof Api.MessageActionChatAddUser) return action.users.some(id => String(id) === userId);
  if (action instanceof Api.MessageActionChatDeleteUser) return String(action.userId) === userId;
  return fromId instanceof Api.PeerUser && String(fromId.userId) === userId &&
    (action instanceof Api.MessageActionChatJoinedByLink || action instanceof Api.MessageActionChatJoinedByRequest ||
      action instanceof Api.MessageActionChatJoinedViaCommunity);
}

export function listenForMembershipChanges(client, userId, changed) {
  client.addEventHandler(update => {
    if (affectsAccount(update, userId)) changed();
  }, new Raw({ types: [Api.UpdateChannel, Api.UpdateChat, ...participantChanges,
    Api.UpdateNewMessage, Api.UpdateNewChannelMessage] }));
}
