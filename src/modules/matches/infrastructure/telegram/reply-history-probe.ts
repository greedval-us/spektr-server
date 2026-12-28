import { type Api, utils } from 'teleproto';
import { isTelegramMessageId, maxTelegramMessageId } from '../../domain/message.ts';
import { safeError } from '../../../../telegram/group-errors.js';
import { paused } from './history-access.ts';
import { indexReplies } from './reply-check.ts';
import type { MessageReader } from './types.ts';

export const historyDeferred = Symbol('historyDeferred');
const windowSize = 100;

// Each member batch has one window for messages and one for missing roots.
// Anchor on the queue head, so new arrivals cannot displace older work.
export class ReplyHistoryProbe {
  readonly #reader: MessageReader;
  readonly #peer: Api.TypeInputPeer;

  constructor(reader: MessageReader, peer: Api.TypeInputPeer) {
    this.#reader = reader;
    this.#peer = peer;
  }

  async supplement(found: Map<number, Api.Message>, ids: ReadonlySet<number>, rejected?: Set<number>) {
    const missing = [...ids].filter(id => isTelegramMessageId(id) && !found.has(id));
    const first = missing[0];
    if (first === undefined) return found.get.bind(found);
    const top = Math.max(...missing.filter(id => id < first + windowSize));
    const wanted = new Set(missing.filter(id => id <= top && id > top - windowSize));
    const lookup = (id: number) => {
      if (ids.has(id) && !found.has(id) && !wanted.has(id)) throw historyDeferred;
      return found.get(id);
    };
    try {
      await this.#read(top, wanted, found, rejected);
    } catch (error) {
      const failure = safeError(error);
      if (error === paused || !failure.retryable || failure.code === 'RESOURCE_EXHAUSTED') throw error;
      // Only the missing IDs depend on this additional RPC. A timeout must
      // not invalidate messages or parents already returned by Telegram.
      return (id: number) => {
        if (wanted.has(id)) throw error;
        return lookup(id);
      };
    }
    return lookup;
  }

  async #read(top: number, wanted: ReadonlySet<number>, found: Map<number, Api.Message>, rejected?: Set<number>) {
    const limit = top - Math.min(...wanted) + 1;
    const { client, request } = this.#reader;
    const rows = await request(() => client.getMessages(this.#peer, {
      limit, ...(top < maxTelegramMessageId && { offsetId: top + 1 }),
    }), 'messages.GetHistory');
    const chatId = utils.getPeerId(this.#peer);
    const messages = indexReplies(rows, chatId, wanted, { history: true, rejected });
    for (const [id, message] of messages) found.set(id, message);
  }
}
