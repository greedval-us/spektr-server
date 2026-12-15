import { Api, utils } from 'teleproto';
import type { Reply } from '../../ports/history.ts';
import type { LoadRoot, MessageReader } from './types.ts';
import { createRootLoader } from './discussion-page.js';

type Entity = Api.Channel | Api.Chat;
type Request = MessageReader['request'];
type MemberPage = { message(id: number): Api.Message | undefined; root: LoadRoot };

// One page of deferred messages per member chat. A preview is validated for
// each item separately and must never populate the member cache.
export class ReplyBatches {
  readonly #ids = new Map<string, number[]>();
  readonly #pages = new Map<string, Promise<MemberPage>>();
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

  async #loadPage(entity: Entity, ids: number[], request: Request, start: number): Promise<MemberPage> {
    const page = await this.#fetch(entity, ids, request);
    const loadRoot = createRootLoader({ client: this.#client, request }, { page, peer: utils.getInputPeer(entity), start });
    return { message: id => page.find(message => message.id === id), root: id => loadRoot(id, 0) };
  }

  member(entity: Entity, request: Request, start: number) {
    const id = utils.getPeerId(entity);
    let pending = this.#pages.get(id);
    if (!pending) {
      pending = this.#loadPage(entity, this.#ids.get(id) ?? [], request, start);
      this.#pages.set(id, pending);
    }
    return pending;
  }

  visitor(entity: Entity, request: Request) {
    const fetch = async (id: number) => (await this.#fetch(entity, [id], request)).find(message => message.id === id);
    return { message: fetch, root: fetch };
  }
}
