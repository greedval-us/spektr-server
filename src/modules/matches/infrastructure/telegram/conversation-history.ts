import { Api, utils, type TelegramClient } from 'teleproto';
import { ConversationAvatars } from './conversation-avatars.ts';
import { conversationAuthor } from './conversation-author.ts';
import { failure } from '../../../../errors.js';
import type { Origin } from '../../application/conversation.ts';
import { excludesCapture, isProtectedChat } from './message-dto.js';

function visible(message: Api.Message, chatId: string) {
  return message instanceof Api.Message && utils.getPeerId(message.peerId) === chatId && !excludesCapture(message);
}

function describe(message: Api.Message) {
  const document = message.media instanceof Api.MessageMediaDocument && message.media.document;
  const file = document instanceof Api.Document ? document : undefined;
  const name = file?.attributes.find(a => a instanceof Api.DocumentAttributeFilename);
  return {
    id: message.id, date: message.date, text: message.message ?? '', outgoing: !!message.out,
    ...conversationAuthor(message), editedAt: message.editHide ? 0 : message.editDate ?? 0,
    photo: message.media instanceof Api.MessageMediaPhoto,
    filename: file ? name?.fileName || file.mimeType || 'Файл' : '', size: String(file?.size ?? 0),
    reply: message.replyTo instanceof Api.MessageReplyHeader ? message.replyTo.replyToMsgId ?? 0 : 0,
  };
}

export class ConversationHistory {
  private readonly avatars = new ConversationAvatars();
  private readonly session;
  constructor(session: (account: string, user: string) => TelegramClient) {
    this.session = session;
  }

  private async connect({ account, userId, chatId }: Origin) {
    const client = this.session(account, userId);
    const chat = await client.getEntity(utils.getPeer(BigInt(chatId)));
    if (!(chat instanceof Api.Channel || chat instanceof Api.Chat) ||
        utils.getPeerId(chat) !== chatId || isProtectedChat(chat)) throw failure('PERMISSION_DENIED');
    return { client, chat };
  }

  async page(origin: Origin, cursor: number, newer: boolean, wholeChat: boolean) {
    const { client, chat } = await this.connect(origin);
    const { anchor, root, chatId } = origin;
    const thread = !wholeChat && root;
    const rows = await client.getMessages(chat, {
      limit: 24, offsetId: cursor || anchor, addOffset: cursor ? 0 : -12,
      reverse: !!cursor && newer, ...(thread && { replyTo: thread }),
    });
    const messages = rows.filter(m => m && (!cursor || (newer ? m.id > cursor : m.id < cursor)))
      .sort((a, b) => a.id - b.id);
    const present = (message: Api.Message) => {
      const item = describe(message);
      return { ...item, avatarKey: this.avatars.register(client, chat, message, item.senderId) };
    };
    const items = messages.filter(m => visible(m, chatId)).map(present);
    const [post] = thread && !cursor ? await client.getMessages(chat, { ids: [thread] }) : [];
    return { anchor, discussion: !!root, items, oldest: messages.at(0)?.id ?? 0, newest: messages.at(-1)?.id ?? 0,
      ...(post && post.id === root && visible(post, chatId) && { post: present(post) }) };
  }

  async avatar(origin: Origin, key: string) {
    const { account, userId, chatId, anchor, avatarSender } = origin;
    const client = this.session(account, userId);
    // A feed row has a stored sender but no Telegram photo location. Only resolve
    // the captured message, never a peer or message supplied by the renderer.
    if (key.endsWith('/0')) {
      if (!avatarSender || key !== avatarSender + '/0') throw failure('INVALID_ARGUMENT');
      key = await this.avatars.resolve(client, chatId, avatarSender, async () => {
        const { chat } = await this.connect(origin);
        const [message] = await client.getMessages(chat, { ids: [anchor] });
        if (!message || message.id !== anchor || !visible(message, chatId) ||
            conversationAuthor(message).senderId !== avatarSender) return '';
        return this.avatars.register(client, chat, message, avatarSender);
      });
    }
    return { avatarKey: key, base64: key ? await this.avatars.read(client, chatId, key) : '' };
  }

  async attachment(origin: Origin, id: number, photo: boolean) {
    const { client, chat } = await this.connect(origin);
    const [message] = await client.getMessages(chat, { ids: [id] });
    if (!message || message.id !== id || !visible(message, origin.chatId)) throw failure('NOT_FOUND');
    const info = describe(message);
    if (photo ? !info.photo : !info.filename || Number(info.size) > 3000000) throw failure('INVALID_ARGUMENT');
    // Prefer a Telegram-sized preview so large originals do not fill the RPC or the account queue.
    const image = message.media instanceof Api.MessageMediaPhoto && message.media.photo;
    const thumb = image instanceof Api.Photo ? image.sizes
      .filter((s): s is Api.PhotoSize => s instanceof Api.PhotoSize && s.size <= 3000000)
      .sort((a, b) => Math.abs(a.w - 640) - Math.abs(b.w - 640))[0] : undefined;
    const data = await client.downloadMedia(message, thumb ? { thumb } : {});
    if (!Buffer.isBuffer(data) || !data.length || data.length > 3000000) throw failure('NOT_FOUND');
    return { base64: data.toString('base64') };
  }
}
