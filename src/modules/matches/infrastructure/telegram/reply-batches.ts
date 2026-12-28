import { Api, utils } from 'teleproto';
import type { PendingReply } from '../../ports/history.ts';
import { replyAttemptLimit } from '../../domain/reply-disposition.ts';
import { ReplyHistoryProbe } from './reply-history-probe.ts';
import { matchesReplyChat } from './reply-check.ts';
import type { LoadRoot, MessageReader, Unread } from './types.ts';
import { discussionRootId } from './discussion-origin.js';
import { excludesCapture } from './message-dto.js';
import { createRootLoader } from './discussion-page.js';

type Entity = Api.Channel | Api.Chat;
type Request = MessageReader['request'];
type Lookup = (id: number) => Api.Message | undefined;
type ReplyPage = { message: Lookup; root: LoadRoot; parent: LoadRoot };
type Recovery = { final: ReadonlySet<number>; probe: ReplyHistoryProbe };

// A batch exists for one sweep only. Preview grants and pages never enter
// the member cache, even when a membership is published mid-sweep.
export class ReplyBatches {
  readonly #ids = new Map<string, number[]>();
  readonly #lastChance = new Map<string, Set<number>>();
  readonly #memberPages = new WeakMap<Entity, Promise<ReplyPage>>();
  readonly #previews = new Map<string, Promise<Unread | undefined>>();
  readonly #visitorPages = new WeakMap<Entity, Promise<ReplyPage>>();
  readonly #client: MessageReader['client'];

  constructor(client: MessageReader['client'], due: PendingReply[]) {
    this.#client = client;
    for (const { chatId, messageId, attempts } of due) {
      const ids = this.#ids.get(chatId) ?? [];
      ids.push(messageId);
      this.#ids.set(chatId, ids);
      if (attempts !== undefined && attempts >= replyAttemptLimit - 1) {
        const final = this.#lastChance.get(chatId) ?? new Set<number>();
        final.add(messageId);
        this.#lastChance.set(chatId, final);
      }
    }
  }

  async #fetch(entity: Entity, ids: number[] | Api.InputMessageReplyTo[], request: Request, visitor: boolean) {
    const peer = utils.getInputPeer(entity);
    const messages = await request(() => this.#client.getMessages(peer, { ids }));
    const chatId = utils.getPeerId(entity);
    return messages.filter(message => matchesReplyChat(message, chatId, visitor));
  }

  async #loadPage(entity: Entity, ids: number[], request: Request, start: number, visitor: boolean): Promise<ReplyPage> {
    const messages = await this.#fetch(entity, ids, request, visitor);
    const requested = new Set(ids);
    const byId = new Map(messages.filter(row => requested.has(row.id)).map(row => [row.id, row]));
    const peer = utils.getInputPeer(entity);
    const reader = { client: this.#client, request };
    const final = visitor ? undefined : this.#lastChance.get(utils.getPeerId(entity));
    const recovery = final && { final, probe: new ReplyHistoryProbe(reader, peer) };
    const message = recovery ? await recovery.probe.supplement(byId, recovery.final) : byId.get.bind(byId);
    // Keep queue order even if getMessages and getHistory return different orders.
    const page = ids.flatMap(id => byId.get(id) ?? []);
    const loadRoot = createRootLoader(reader, { page, peer, start });
    const root: LoadRoot = async id => {
      const candidate = await loadRoot(id, 0);
      return candidate instanceof Api.MessageEmpty ? undefined : candidate;
    };
    let fallback: Promise<Lookup> | undefined;
    const parent: LoadRoot = async id => {
      fallback ??= this.#parents(entity, request, { page, root, start, recovery, visitor });
      return (await fallback)(id);
    };
    return { message, root, parent };
  }

  // Telegram can resolve the direct parent through the reply itself. A nested
  // reply's parent is not necessarily the top of its thread.
  async #parents(entity: Entity, request: Request, { page, root, start, recovery, visitor }: {
    page: Api.Message[]; root: LoadRoot; start: number; recovery: Recovery | undefined; visitor: boolean;
  }): Promise<Lookup> {
    const chatId = utils.getPeerId(entity);
    const parents = new Map<number, Api.InputMessageReplyTo>();
    const missing = new Set<number>();
    for (const message of page) {
      if (excludesCapture(message)) continue;
      const id = discussionRootId(message, chatId);
      if (!id || message.date < start || await root(id)) continue;
      if (recovery?.final.has(message.id)) missing.add(id);
      if (message.replyTo instanceof Api.MessageReplyHeader && message.replyTo.replyToMsgId === id && !parents.has(id)) {
        parents.set(id, new Api.InputMessageReplyTo({ id: message.id }));
      }
    }
    const result = new Map<number, Api.Message>();
    const fetched = parents.size ? await this.#fetch(entity, [...parents.values()], request, visitor) : [];
    for (const message of fetched) {
      if (parents.has(message.id)) result.set(message.id, message);
    }
    return recovery ? recovery.probe.supplement(result, missing) : result.get.bind(result);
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
    let pending = pages.get(entity);
    if (!pending) {
      pending = this.#loadPage(entity, this.#ids.get(id) ?? [], request, start, visitor);
      pages.set(entity, pending);
    }
    return pending;
  }
}
