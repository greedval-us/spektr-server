import { Api, utils } from 'teleproto';
import type { TelegramConnection } from '../../../../telegram/types.ts';
import { failure } from '../../../../errors.js';
import { excludesCapture, isProtectedChat } from './message-dto.js';

export async function conversationChat(client: TelegramConnection, chatId: string) {
  const chat = await client.getEntity(utils.getPeer(BigInt(chatId)));
  if (!(chat instanceof Api.Channel || chat instanceof Api.Chat) || (chat instanceof Api.Chat && chat.deactivated) ||
      utils.getPeerId(chat) !== chatId || isProtectedChat(chat)) throw failure('PERMISSION_DENIED');
  return chat;
}

export function visible(message: Api.TypeMessage | undefined, chatId: string): message is Api.Message {
  return message instanceof Api.Message && !!message.peerId &&
    utils.getPeerId(message.peerId) === chatId && !excludesCapture(message);
}
