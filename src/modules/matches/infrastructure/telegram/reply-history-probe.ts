import { Api, utils } from 'teleproto';
import { isTelegramMessageId, maxTelegramMessageId } from '../../domain/message.ts';
import { safeError } from '../../../../telegram/group-errors.js';
import { paused } from './history-access.ts';
import type { MessageReader } from './types.ts';

// A by-ID miss can still be visible in the member timeline. One bounded
// history read per batch, never a search by text or a substitute parent.
export class ReplyHistoryProbe {
  readonly #reader: MessageReader;
  readonly #peer: Api.TypeInputPeer;
  #used = false;

  constructor(reader: MessageReader, peer: Api.TypeInputPeer) {
    this.#reader = reader;
    this.#peer = peer;
  }

  async supplement(found: Map<number, Api.Message>, ids: ReadonlySet<number>) {
    const lookup = (id: number) => found.get(id);
    if (this.#used) return lookup;
    const wanted = new Set([...ids].filter(id => isTelegramMessageId(id) && !found.has(id)));
    if (!wanted.size) return lookup;
    this.#used = true;
    try {
      await this.#read(wanted, found);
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

  async #read(wanted: ReadonlySet<number>, found: Map<number, Api.Message>) {
    const top = Math.max(...wanted);
    const limit = Math.min(100, top - Math.min(...wanted) + 1);
    const { client, request } = this.#reader;
    const rows = await request(() => client.getMessages(this.#peer, {
      limit, ...(top < maxTelegramMessageId && { offsetId: top + 1 }),
    }), 'messages.GetHistory');
    const chatId = utils.getPeerId(this.#peer);
    for (const row of rows) {
      if (row instanceof Api.Message && wanted.has(row.id) && Number.isSafeInteger(row.date) && row.date > 0 &&
          row.peerId && utils.getPeerId(row.peerId) === chatId) {
        found.set(row.id, row);
      }
    }
  }
}
