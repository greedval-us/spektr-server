import { Api, utils } from 'teleproto';
import type { Reply } from '../../ports/history.ts';
import type { LoadRoot, MessageReader, Unread } from './types.ts';
import { createRootLoader } from './discussion-page.js';

type Entity = Api.Channel | Api.Chat;
type Request = MessageReader['request'];
type ReplyPage = { message(id: number): Api.Message | undefined; root: LoadRoot };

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

  async #fetch(entity: Entity, ids: number[], request: Request) {
    const peer = utils.getInputPeer(entity);
    const messages = await request(() => this.#client.getMessages(peer, { ids }));
    const chatId = utils.getPeerId(entity);
    return messages.filter(message => message instanceof Api.Message && utils.getPeerId(message.peerId) === chatId);
  }

  async #loadPage(entity: Entity, ids: number[], request: Request, start: number): Promise<ReplyPage> {
    const page = await this.#fetch(entity, ids, request);
    const loadRoot = createRootLoader({ client: this.#client, request }, { page, peer: utils.getInputPeer(entity), start });
    return { message: id => page.find(message => message.id === id), root: id => loadRoot(id, 0) };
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
