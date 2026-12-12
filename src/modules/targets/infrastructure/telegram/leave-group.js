import { Api, utils } from 'teleproto';
import { rpcErrorName, safeError } from '../../../../telegram/group-errors.js';

// The dialog's marked peer ID is stable even if a username is reassigned.
// Never delete history, revoke messages, or operate on a private conversation.
/** @param {import('../../../../telegram/types.ts').TelegramConnection} client
 * @param {() => void} requireActive @param {import('../../../../telegram/types.ts').Invoke} invoke
 * @param {string} chatId @param {() => Promise<boolean | void>} [beforeLeave]
 * @returns {ReturnType<import('../../ports/accounts.ts').DepartureAccount['leaveGroup']>} */
export async function leaveGroup(client, requireActive, invoke, chatId, beforeLeave) {
  if (!/^-[1-9]\d*$/.test(chatId)) throw Object.assign(new Error(), { code: 'INVALID_ARGUMENT' });
  try {
    requireActive();
    for await (const dialog of client.iterDialogs({ includeCommunities: true })) {
      requireActive();
      if (String(dialog.id) !== chatId) continue;
      const chat = dialog.entity;
      if (!(chat instanceof Api.Channel || chat instanceof Api.Chat) || utils.getPeerId(chat) !== chatId) return 'blocked';
      if (chat.left || ('deactivated' in chat && chat.deactivated) || ('migratedTo' in chat && chat.migratedTo)) return 'absent';
      if (chat.creator) return 'owner';
      const channel = chat instanceof Api.Channel ? utils.getInputChannel(dialog.inputEntity) : null;
      if (channel && (!('channelId' in channel) || String(channel.channelId) !== String(chat.id))) return 'blocked';
      if (await beforeLeave?.() === false) return 'retained';
      requireActive();
      if (channel) {
        await invoke(new Api.channels.LeaveChannel({ channel }));
      } else {
        await invoke(new Api.messages.DeleteChatUser({ chatId: chat.id, userId: new Api.InputUserSelf(), revokeHistory: false }));
      }
      return 'left';
    }
    requireActive();
    return 'absent';
  } catch (error) {
    const name = rpcErrorName(error);
    if (name === 'USER_CREATOR') return 'owner';
    if (name === 'USER_NOT_PARTICIPANT') return 'absent';
    throw safeError(error);
  }
}
