import type { TelegramConnection } from '../../../../telegram/types.ts';
import type { Origin } from '../../application/conversation.ts';
import { failure } from '../../../../errors.js';
import { conversationError } from './conversation-errors.ts';

type Session = (account: string, user: string) => TelegramConnection;

// Share the page DTO only while it is being built. Teleproto iterators remain private to each read.
export class ConversationReads<Page> {
  readonly #pages = new WeakMap<TelegramConnection, Map<string, Promise<Page>>>();
  readonly #session: Session;

  constructor(session: Session) { this.#session = session; }

  async page(origin: Origin, cursor: number, newer: boolean, wholeChat: boolean,
    load: (client: TelegramConnection) => Promise<Page>) {
    const { account, userId, chatId, anchor, root } = origin;
    const client = this.#session(account, userId);
    const pages = this.#pages.get(client) ?? new Map<string, Promise<Page>>();
    this.#pages.set(client, pages);
    const key = JSON.stringify([chatId, anchor, root, cursor, newer, wholeChat]);
    const pending = pages.get(key);
    if (pending) return pending;
    const request = this.interactive(origin, load, client);
    pages.set(key, request);
    try { return await request; }
    finally { pages.delete(key); }
  }

  async interactive<T>({ account, userId }: Origin, load: (client: TelegramConnection) => Promise<T>,
    client = this.#session(account, userId)) {
    const check = () => {
      if (this.#session(account, userId) !== client) throw failure('UNAVAILABLE');
    };
    const run = async () => {
      const result = await load(client);
      check();
      return result;
    };
    try {
      return await (client.withDispatchCheck ? client.withDispatchCheck(check, run, 'interactive') : load(client));
    } catch (error) {
      throw conversationError(error);
    }
  }
}
