import { Api, utils } from 'teleproto';
import type { Reply } from '../../ports/history.ts';
import type { LoadRoot, MessageReader, Unread } from './types.ts';
import { discussionRootId } from './discussion-origin.js';
import { excludesCapture } from './message-dto.js';
import { createRootLoader } from './discussion-page.js';

type Entity = Api.Channel | Api.Chat;
type Request = MessageReader['request'];
type ReplyPage = { message(id: number): Api.Message | undefined; root: LoadRoot; parent: LoadRoot };

// A batch exists for one sweep only. Preview grants and pages never enter
// the member cache, even when a membership is published mid-sweep.
export class ReplyBatches {
  readonly #ids = new Map<string, number[]>();
  readonly #memberPages = new Map<string, Promise<ReplyPage>>();
  readonly #previews = new Map<string, Promise<Unread | undefined>>();
  readonly #visitorPages = new Map<string, Promise<ReplyPage>>();
  readonly #client: MessageReader['client'];

  constructor(client: MessageReader['client'], due: Reply[]) {
    this.#client = client;
    for (const { chatId, messageId } of due) {
      const ids = this.#ids.get(chatId) ?? [];
      ids.push(messageId);
      this.#ids.set(chatId, ids);
    }
  }

  async #fetch(entity: Entity, ids: number[] | Api.InputMessageReplyTo[], request: Request) {
    const peer = utils.getInputPeer(entity);
    const messages = await request(() => this.#client.getMessages(peer, { ids }));
    const chatId = utils.getPeerId(entity);
    return messages.filter(message => message instanceof Api.Message && message.peerId && utils.getPeerId(message.peerId) === chatId);
  }

  async #loadPage(entity: Entity, ids: number[], request: Request, start: number): Promise<ReplyPage> {
    const page = await this.#fetch(entity, ids, request);
    const loadRoot = createRootLoader({ client: this.#client, request }, { page, peer: utils.getInputPeer(entity), start });
    const byId = new Map(page.map(message => [message.id, message]));
    const root: LoadRoot = id => loadRoot(id, 0);
    let fallback: Promise<Map<number, Api.Message>> | undefined;
    const parent: LoadRoot = async id => {
      fallback ??= this.#directParents(entity, page, root, request, start);
      return (await fallback).get(id);
    };
    return { message: id => byId.get(id), root, parent };
  }

  // Telegram can resolve the direct parent through the reply itself. A nested
  // reply's parent is not necessarily the top of its thread.
  async #directParents(entity: Entity, page: Api.Message[], root: LoadRoot, request: Request, start: number) {
    const chatId = utils.getPeerId(entity);
    const parents = new Map<number, Api.InputMessageReplyTo>();
    for (const message of page) {
      const id = discussionRootId(message, chatId);
      if (!id || message.date < start || excludesCapture(message) || parents.has(id) ||
          !(message.replyTo instanceof Api.MessageReplyHeader) || message.replyTo.replyToMsgId !== id) continue;
      if (!await root(id)) parents.set(id, new Api.InputMessageReplyTo({ id: message.id }));
    }
    const result = new Map<number, Api.Message>();
    if (!parents.size) return result;
    const fetched = await this.#fetch(entity, [...parents.values()], request);
    for (const message of fetched) {
      if (parents.has(message.id)) result.set(message.id, message);
    }
    return result;
  }

  preview(chatId: string, resolve: () => Promise<Unread[]>) {
    let pending = this.#previews.get(chatId);
    if (!pending) {
      pending = resolve().then(rows => rows[0]);
      this.#previews.set(chatId, pending);
    }
    return pending;
  }

  page(entity: Entity, request: Request, start: number, visitor: boolean) {
    const id = utils.getPeerId(entity);
    const pages = visitor ? this.#visitorPages : this.#memberPages;
    let pending = pages.get(id);
    if (!pending) {
      pending = this.#loadPage(entity, this.#ids.get(id) ?? [], request, start);
      pages.set(id, pending);
    }
    return pending;
  }
}
