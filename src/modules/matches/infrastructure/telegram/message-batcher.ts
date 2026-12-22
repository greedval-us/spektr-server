import { setImmediate, setTimeout } from 'node:timers/promises';
import { unreadSchedule } from '../../../../config/telegram.js';

type Message = { id: number };
type Fetch<T> = (ids: number[]) => Promise<ReadonlyArray<T | null | undefined>>;
type Batch<T> = { ids: Set<number>; results: Promise<Map<number, T>> };

// One instance per account. Never combine message IDs from different chats.
export class MessageBatcher<T extends Message> {
  #batches = new Map<string, Batch<T>>();
  readonly #delayMs: number;

  constructor(delayMs = 0) { this.#delayMs = delayMs; }

  async load(groupId: string, messageId: number, fetch: Fetch<T>): Promise<T | undefined> {
    let batch = this.#batches.get(groupId);
    if (!batch || (batch.ids.size >= unreadSchedule.pageSize && !batch.ids.has(messageId))) {
      const ids = new Set<number>();
      batch = { ids, results: this.#read(groupId, ids, fetch) };
      this.#batches.set(groupId, batch);
    }
    batch.ids.add(messageId);
    return (await batch.results).get(messageId);
  }

  async #read(groupId: string, ids: Set<number>, fetch: Fetch<T>): Promise<Map<number, T>> {
    if (this.#delayMs) await setTimeout(this.#delayMs);
    else await setImmediate();
    if (this.#batches.get(groupId)?.ids === ids) this.#batches.delete(groupId);
    const messages = await fetch([...ids]);
    const byId = new Map<number, T>();
    for (const message of messages) if (message) byId.set(message.id, message);
    return byId;
  }
}
