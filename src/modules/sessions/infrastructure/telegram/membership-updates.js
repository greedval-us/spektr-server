// @ts-check
/** @import { TelegramConnection } from '../../../../telegram/types.ts' */
import { Api } from 'teleproto';
import { Raw } from 'teleproto/events';

const participantChanges = [Api.UpdateChatParticipant, Api.UpdateChannelParticipant,
  Api.UpdateChatParticipantAdd, Api.UpdateChatParticipantDelete];

/** @param {Api.TypeUpdate} update @param {string} userId */
function affectsAccount(update, userId) {
  // These updates carry a chat ID only. The dialog list confirms actual membership.
  if (update instanceof Api.UpdateChannel || update instanceof Api.UpdateChat) return true;
  if ('userId' in update && participantChanges.some(Type => update instanceof Type)) return String(update.userId) === userId;

  if (!('message' in update)) return false;
  const message = update.message;
  if (!(message instanceof Api.MessageService)) return false;
  const { action, fromId } = message;
  if (action instanceof Api.MessageActionChatAddUser) return action.users.some(id => String(id) === userId);
  if (action instanceof Api.MessageActionChatDeleteUser) return String(action.userId) === userId;
  return fromId instanceof Api.PeerUser && String(fromId.userId) === userId &&
    (action instanceof Api.MessageActionChatJoinedByLink || action instanceof Api.MessageActionChatJoinedByRequest ||
      action instanceof Api.MessageActionChatJoinedViaCommunity);
}

/** @param {TelegramConnection} client @param {string} userId @param {() => void} changed */
export function listenForMembershipChanges(client, userId, changed) {
  client.addEventHandler(/** @param {Api.TypeUpdate} update */ update => {
    if (affectsAccount(update, userId)) changed();
  }, new Raw({ types: [Api.UpdateChannel, Api.UpdateChat, ...participantChanges,
    Api.UpdateNewMessage, Api.UpdateNewChannelMessage] }));
}
