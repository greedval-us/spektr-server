import { Api } from 'teleproto';
import { failure } from '../../../../errors.js';
import type { TelegramConnection } from '../../../../telegram/types.ts';
import type { LinkTarget, Origin } from '../../application/conversation.ts';
import { telegramPost } from '../../domain/telegram-links.ts';
import { conversationChat, visible } from './conversation-access.ts';
import { discussionRootId } from './discussion-origin.js';
import { discussionPost } from './discussion-post.ts';

export class TelegramMatchLinks {
  readonly #client: TelegramConnection;

  constructor(client: TelegramConnection) { this.#client = client; }

  async resolve(origin: Origin, { channelId, postId, comment }: LinkTarget) {
    const channel = await conversationChat(this.#client, channelId);
    if (!(channel instanceof Api.Channel)) throw failure('PERMISSION_DENIED');
    const [post] = await this.#client.getMessages(channel, { ids: [postId] });
    if (!visible(post, channelId) || post.id !== postId) throw failure('NOT_FOUND');
    // A public username can change hands. Use the current owner of the stored numeric ID.
    const username = channel.username || channel.usernames?.find(entry => entry.active)?.username;
    const url = telegramPost(channelId, String(postId), username);
    if (!comment) return url;
    await this.#verifyComment(post, origin);
    return url + '?comment=' + origin.anchor;
  }

  async #verifyComment(post: Api.Message, { chatId, root, anchor }: Origin) {
    if (discussionPost(post)?.groupId !== chatId) throw failure('NOT_FOUND');
    const group = await conversationChat(this.#client, chatId);
    // Fetch both IDs in one call. Telegram can omit deleted messages or return placeholders.
    const rows = await this.#client.getMessages(group, { ids: [root, anchor] });
    const reply = rows.find(row => row?.id === anchor);
    if (!visible(reply, chatId) || discussionRootId(reply, chatId) !== root ||
        !rows.some(row => visible(row, chatId) && row.id === root)) throw failure('NOT_FOUND');
  }
}
