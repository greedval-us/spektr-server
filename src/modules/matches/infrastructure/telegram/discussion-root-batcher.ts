import { setImmediate } from 'node:timers/promises';
import { unreadSchedule } from '../../../../config/telegram.js';

type Message = { id: number };
type Fetch<T> = (ids: number[]) => Promise<ReadonlyArray<T | null | undefined>>;
type Batch<T> = { ids: number[]; results: Promise<Map<number, T>> };

// One instance per account. Pending roots from different linked groups must never share a fetch.
export class DiscussionRootBatcher<T extends Message> {
  #batches = new Map<string, Batch<T>>();

  async load(groupId: string, rootId: number, fetch: Fetch<T>): Promise<T | undefined> {
    let batch = this.#batches.get(groupId);
    if (!batch || batch.ids.length >= unreadSchedule.pageSize) {
      const ids: number[] = [];
      batch = { ids, results: this.#read(groupId, ids, fetch) };
      this.#batches.set(groupId, batch);
    }
    batch.ids.push(rootId);
    return (await batch.results).get(rootId);
  }

  async #read(groupId: string, ids: number[], fetch: Fetch<T>): Promise<Map<number, T>> {
    await setImmediate();
    if (this.#batches.get(groupId)?.ids === ids) this.#batches.delete(groupId);
    const messages = await fetch(ids);
    const roots = new Map<number, T>();
    for (const message of messages) if (message) roots.set(message.id, message);
    return roots;
  }
}
