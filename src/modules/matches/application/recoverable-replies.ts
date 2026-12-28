import { mergePendingEdit } from '../domain/reply-revisions.ts';
import { logEvent } from '../../../shared/logger.ts';
import type { EditJournal, RecordedEdit } from '../ports/edit-journal.ts';
import type { EditReceipt, PendingReply, Reply, ReplyOutcome, ReplyCheck, ReplyQueue } from '../ports/history.ts';

// Ordinary history can be replayed from its cursor. A live edit can be behind
// that cursor, so keep its coordinates until a durable owner takes over.
export class RecoverableReplies implements ReplyQueue {
  readonly #target: ReplyQueue;
  readonly #journal: EditJournal;
  readonly #limit: number;
  readonly #pending = new Map<string, { item: Reply; saved: Promise<void> }>();
  #reported = false;

  constructor(target: ReplyQueue, journal: EditJournal, limit: number) {
    this.#target = target;
    this.#journal = journal;
    this.#limit = limit;
  }

  #reportFailure() {
    if (!this.#reported) logEvent('telegram.edit.journal.failed');
    this.#reported = true;
  }

  async #record(userId: string, item: Reply, ready: boolean) {
    try {
      const token = await this.#journal.record(userId, item, ready);
      this.#reported = false;
      return token;
    } catch {
      this.#reportFailure();
      await this.#target.enqueue(userId, item);
      return null;
    }
  }

  async beginEdit(userId: string, item: Reply): Promise<EditReceipt> {
    const token = await this.#record(userId, item, false);
    return { finish: async retry => {
      if (!token) return;
      if (!retry) return this.#acknowledge([token]);
      try { await this.#journal.retry(token); }
      catch {
        this.#reportFailure();
        await this.#target.enqueue(userId, item);
      }
    } };
  }

  enqueue(userId: string, item: Reply) {
    if (!item.edited) return this.#target.enqueue(userId, item);
    const key = userId + ':' + item.chatId + ':' + item.messageId;
    const pending = this.#pending.get(key);
    if (pending) {
      mergePendingEdit(pending.item, item);
      return pending.saved;
    }
    // Coalesce only until dispatch. An edit arriving during a disk write must
    // acquire a fresh token, even when its predecessor is still unconfirmed.
    const row = { chatId: item.chatId, messageId: item.messageId, edited: true, editPts: item.editPts,
      ...(item.parentId && { parentId: item.parentId }), ...(item.rootId && { rootId: item.rootId }) };
    const saved = Promise.resolve().then(async () => {
      this.#pending.delete(key);
      await this.#record(userId, row, true);
    });
    this.#pending.set(key, { item: row, saved });
    return saved;
  }

  async #acknowledge(tokens: string[]) {
    // PostgreSQL already owns the result. A failed cleanup can cause a safe replay.
    try { await this.#journal.acknowledge(tokens); }
    catch { this.#reportFailure(); }
  }

  // Invoked by the single reader of the verified identity. Limit the amount
  // brought back into memory even after a long database outage.
  async due(userId: string, priority?: ReadonlySet<string>, members?: ReadonlySet<string>, readable?: ReadonlySet<string>) {
    let edits: RecordedEdit[] = [];
    try { edits = await this.#journal.pending(userId, this.#limit); }
    catch { this.#reportFailure(); }
    if (edits.length) {
      const writes = await Promise.allSettled(edits.map(async ({ item, token }) => {
        await this.#target.enqueue(userId, item);
        return token;
      }));
      const saved = writes.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
      if (saved.length) await this.#acknowledge(saved);
      const failure = writes.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
    return this.#target.due(userId, priority, members, readable);
  }

  async nextDelay(userId: string, readable: ReadonlySet<string>) {
    return this.#target.nextDelay?.(userId, readable);
  }

  async recordLimit(userId: string, item: PendingReply, check: ReplyCheck) {
    await this.#target.recordLimit?.(userId, item, check);
  }

  settle(userId: string, item: PendingReply, resolved: ReplyOutcome, check?: ReplyCheck) {
    return this.#target.settle(userId, item, resolved, check);
  }
}
