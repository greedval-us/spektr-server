import { failure } from '../../../errors.js';
import { isPositiveId } from '../../../validation.js';
import { isTelegramMessageId } from '../domain/message.ts';
type ConversationQuery = { id?: string; cursor?: number; newer?: boolean; wholeChat?: boolean };
type AttachmentQuery = { id?: string; messageId?: number; photo?: boolean };


export type Origin = { account: string; userId: string; avatarSender?: string | null; chatId: string; anchor: number; root: number };
interface History<ConversationPage> {
  page(origin: Origin, cursor: number, newer: boolean, wholeChat: boolean): Promise<ConversationPage>;
  avatar(origin: Origin, key: string): Promise<{ base64: string }>;
  attachment(origin: Origin, id: number, photo: boolean): Promise<{ base64: string }>;
}

export class Conversation<Page> {
  private readonly lookup;
  private readonly history;
  constructor(lookup: (id: string) => Promise<Origin | undefined>, history: History<Page>) {
    this.lookup = lookup;
    this.history = history;
  }

  private async origin(id: string) {
    if (!isPositiveId(id)) throw failure('INVALID_ARGUMENT');
    const origin = await this.lookup(id);
    if (!origin || !isPositiveId(origin.userId) || !isTelegramMessageId(origin.anchor)) throw failure('NOT_FOUND');
    return origin;
  }

  async page({ id = '', cursor = 0, newer = false, wholeChat = false }: ConversationQuery) {
    if (cursor !== 0 && !isTelegramMessageId(cursor)) throw failure('INVALID_ARGUMENT');
    return this.history.page(await this.origin(id), cursor, newer, wholeChat);
  }

  async avatar({ id = '', key = '' }: { id?: string; key?: string }) {
    if (!/^-?\d{1,20}\/-?\d{1,20}$/.test(key)) throw failure('INVALID_ARGUMENT');
    return this.history.avatar(await this.origin(id), key);
  }

  async attachment({ id = '', messageId, photo = false }: AttachmentQuery) {
    if (!isTelegramMessageId(messageId)) throw failure('INVALID_ARGUMENT');
    return this.history.attachment(await this.origin(id), messageId, photo);
  }
}
