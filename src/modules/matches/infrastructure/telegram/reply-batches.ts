import { Api, utils } from 'teleproto';
import type { PendingReply } from '../../ports/history.ts';
import { replyAttemptLimit } from '../../domain/reply-disposition.ts';
import { isTelegramMessageId } from '../../domain/message.ts';
import { ReplyHistoryProbe } from './reply-history-probe.ts';
import { indexReplies } from './reply-check.ts';
import type { LoadRoot, MessageReader, Unread } from './types.ts';
import { discussionRootId } from './discussion-origin.js';
import { excludesCapture } from './message-dto.js';
import { createRootLoader } from './discussion-page.js';

type Entity = Api.Channel | Api.Chat;
type Request = MessageReader['request'];
type Lookup = (id: number) => Api.Message | undefined;
type ReplyPage = { message: Lookup; root: LoadRoot; parent: LoadRoot; rejected: ReadonlySet<number> };
type Recovery = { final: ReadonlySet<number>; probe: ReplyHistoryProbe };

// A batch exists for one sweep only. Preview grants and pages never enter
// the member cache, even when a membership is published mid-sweep.
export class ReplyBatches {
  readonly #ids = new Map<string, number[]>();
  readonly #roots = new Map<string, Set<number>>();
  readonly #memberOnly = new Map<string, Set<number>>();
  readonly #lastChance = new Map<string, Set<number>>();
  readonly #memberPages = new WeakMap<Entity, Promise<ReplyPage>>();
  readonly #previews = new Map<string, Promise<Unread | undefined>>();
  readonly #visitorPages = new WeakMap<Entity, Promise<ReplyPage>>();
  readonly #client: MessageReader['client'];

  constructor(client: MessageReader['client'], due: PendingReply[]) {
    this.#client = client;
    for (const { chatId, messageId, rootId, attempts, diagnostic } of due) {
      const ids = this.#ids.get(chatId) ?? [];
      ids.push(messageId);
      this.#ids.set(chatId, ids);
      if (isTelegramMessageId(rootId) && rootId < messageId) {
        const roots = this.#roots.get(chatId) ?? new Set<number>();
        roots.add(rootId);
        this.#roots.set(chatId, roots);
      }
      if (diagnostic) {
        const restricted = this.#memberOnly.get(chatId) ?? new Set<number>();
        restricted.add(messageId);
        this.#memberOnly.set(chatId, restricted);
      }
      if (attempts !== undefined && attempts >= replyAttemptLimit - 1) {
        const final = this.#lastChance.get(chatId) ?? new Set<number>();
        final.add(messageId);
        this.#lastChance.set(chatId, final);
      }
    }
  }

  async #fetch(entity: Entity, ids: number[] | Api.InputMessageReplyTo[], request: Request) {
    const peer = utils.getInputPeer(entity);
    return request(() => this.#client.getMessages(peer, { ids }));
  }

  async #loadPage(entity: Entity, ids: number[], request: Request, start: number, visitor: boolean): Promise<ReplyPage> {
    const rejected = new Set<number>();
    const chatId = utils.getPeerId(entity);
    const wanted = new Set(ids);
    // Keep one Telegram request (100 IDs) and the existing 48-marker cap.
    // Stored roots are lookup hints only. The live reply header selects the root.
    // A missing diagnostic reply can be archived. Keep its evidence isolated
    // from extra IDs, including those from ordinary checks in the same batch.
    const roots = !visitor && !this.#memberOnly.has(chatId) && entity instanceof Api.Channel && entity.megagroup
      ? this.#roots.get(chatId) : undefined;
    const prefetched = new Map<number, Api.Message | undefined>();
    for (const root of roots ?? []) {
      if (wanted.size >= 100) break;
      if (!wanted.has(root)) prefetched.set(root, undefined);
      wanted.add(root);
    }
    const messages = await this.#fetch(entity, [...wanted], request);
    const byId = indexReplies(messages, chatId, wanted, { preview: visitor, rejected });
    for (const id of prefetched.keys()) {
      if (rejected.has(id)) prefetched.delete(id);
      else prefetched.set(id, byId.get(id));
      byId.delete(id);
    }
    const peer = utils.getInputPeer(entity);
    const reader = { client: this.#client, request };
    const final = visitor ? undefined : this.#lastChance.get(chatId);
    const recovery = final && { final, probe: new ReplyHistoryProbe(reader, peer) };
    const message = recovery ? await recovery.probe.supplement(byId, recovery.final, rejected) : byId.get.bind(byId);
    // Keep queue order even if getMessages and getHistory return different orders.
    const page = ids.flatMap(id => byId.get(id) ?? []);
    const loadRoot = createRootLoader(reader, { page, peer, start }, prefetched);
    const root: LoadRoot = async id => {
      const candidate = await loadRoot(id, 0);
      return candidate instanceof Api.MessageEmpty ? undefined : candidate;
    };
    let fallback: Promise<Lookup> | undefined;
    const parent: LoadRoot = async id => {
      fallback ??= this.#parents(entity, request, { page, root, start, recovery, visitor });
      return (await fallback)(id);
    };
    return { message, root, parent, rejected };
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
    const fetched = parents.size ? await this.#fetch(entity, [...parents.values()], request) : [];
    const result = indexReplies(fetched, chatId, new Set(parents.keys()), { preview: visitor });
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
      const ids = this.#ids.get(id) ?? [];
      const restricted = visitor && this.#memberOnly.get(id);
      pending = this.#loadPage(entity, restricted ? ids.filter(mid => !restricted.has(mid)) : ids, request, start, visitor);
      pages.set(entity, pending);
    }
    return pending;
  }
}
