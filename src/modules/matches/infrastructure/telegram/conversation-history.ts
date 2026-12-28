import { Api } from 'teleproto';
import type { TelegramConnection } from '../../../../telegram/types.ts';
import { ConversationReads } from './conversation-reads.ts';
import { ConversationAvatars } from './conversation-avatars.ts';
import { conversationAuthor } from './conversation-author.ts';
import { failure } from '../../../../errors.js';
import type { Origin, LinkTarget } from '../../application/conversation.ts';
import { conversationChat, visible } from './conversation-access.ts';
import { TelegramMatchLinks } from './telegram-match-links.ts';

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
  private readonly reads: ConversationReads<Awaited<ReturnType<ConversationHistory['loadPage']>>>;
  private readonly session;
  constructor(session: (account: string, user: string) => TelegramConnection) {
    this.session = session;
    this.reads = new ConversationReads(session);
  }

  async link(origin: Origin, target: LinkTarget) {
    return this.reads.interactive(origin, client => new TelegramMatchLinks(client).resolve(origin, target));
  }

  async page(origin: Origin, cursor: number, newer: boolean, wholeChat: boolean) {
    return this.reads.page(origin, cursor, newer, wholeChat,
      client => this.loadPage(client, origin, cursor, newer, wholeChat));
  }

  private async loadPage(client: TelegramConnection, origin: Origin, cursor: number, newer: boolean, wholeChat: boolean) {
    const chat = await conversationChat(client, origin.chatId);
    const { anchor, root, chatId } = origin;
    const thread = !wholeChat && root;
    const rows = await client.getMessages(chat, {
      limit: 24, offsetId: cursor || anchor, addOffset: cursor ? 0 : -12,
      reverse: !!cursor && newer, ...(thread && { replyTo: thread }),
    });
    const messages = rows.filter(m => m && (!cursor || (newer ? m.id > cursor : m.id < cursor)))
      .sort((a, b) => a.id - b.id);
    // Telegram can return neighbours of a deleted message for the same offset.
    // Validate the anchor before registering avatars or requesting the parent post.
    const available = messages.filter(message => visible(message, chatId));
    if (!cursor && !available.some(message => message.id === anchor)) throw failure('NOT_FOUND');
    const present = (message: Api.Message) => {
      const item = describe(message);
      return { ...item, avatarKey: this.avatars.register(client, chat, message, item.senderId) };
    };
    const items = available.map(present);
    let post = thread && !cursor ? items.find(item => item.id === thread) : undefined;
    if (thread && !cursor && !messages.some(row => row.id === thread)) {
      try {
        const [parent] = await client.getMessages(chat, { ids: [thread] });
        if (parent?.id === thread && visible(parent, chatId)) post = present(parent);
      } catch { /* The scheduler records RPC errors. Keep the replies if the original is unavailable. */ }
    }
    return { anchor, discussion: !!root, chatTitle: chat.title, items, oldest: messages.at(0)?.id ?? 0, newest: messages.at(-1)?.id ?? 0,
      ...(post && { post }) };
  }

  async avatar(origin: Origin, key: string) {
    const { account, userId, chatId, anchor, avatarSender } = origin;
    const client = this.session(account, userId);
    // A feed row has a stored sender but no Telegram photo location. Only resolve
    // the captured message, never a peer or message supplied by the renderer.
    if (key.endsWith('/0')) {
      if (!avatarSender || key !== avatarSender + '/0') throw failure('INVALID_ARGUMENT');
      key = await this.avatars.resolve(client, chatId, avatarSender, anchor, async ids => {
        if (this.session(account, userId) !== client) throw failure('UNAVAILABLE');
        const chat = await conversationChat(client, chatId);
        const rows = await client.getMessages(chat, { ids });
        return rows.filter(m => m && visible(m, chatId)).map(message => ({ id: message.id, message, chat }));
      });
    }
    return { avatarKey: key, base64: key ? await this.avatars.read(client, chatId, key) : '' };
  }

  async attachment(origin: Origin, id: number, photo: boolean) {
    const client = this.session(origin.account, origin.userId);
    const chat = await conversationChat(client, origin.chatId);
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
