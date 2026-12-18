import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { deferredBatch } from '../../../../config/database.js';
import { isNegativeId, isPositiveId } from '../../../../validation.js';
import { isTelegramMessageId } from '../../domain/message.ts';
import type { EditJournal, RecordedEdit } from '../../ports/edit-journal.ts';
import type { Reply } from '../../ports/history.ts';
import type { Command, Response } from './journal-commands.ts';

type Request = { command: Command; result: PromiseWithResolvers<RecordedEdit[]> };
const unavailable = () => Error('Edit journal unavailable');

// Disk sync belongs to a dedicated worker. Only one transaction is in flight,
// and a request is acknowledged after the worker reports a successful COMMIT.
export class LocalEditJournal implements EditJournal {
  readonly #directory: string;
  readonly #waiting: Request[] = [];
  #active: Request[] = [];
  #worker: Worker | undefined;
  #scheduled = false;
  #closing: Promise<void> | undefined;

  constructor(directory: string) { this.#directory = directory; }

  async open() {
    if (this.#worker || this.#closing) throw unavailable();
    const worker = this.#worker = new Worker(new URL('./journal-worker.ts', import.meta.url), {
      workerData: this.#directory, execArgv: [],
    });
    worker.on('message', (response: Response) => {
      const batch = this.#active;
      this.#active = [];
      batch.forEach(({ result }, index) => {
        const rows = response?.[index];
        if (rows) result.resolve(rows);
        else result.reject(unavailable());
      });
      this.#schedule();
    });
    const disconnect = () => {
      this.#worker = undefined;
      for (const request of this.#active) request.result.reject(unavailable());
      for (const request of this.#waiting) request.result.reject(unavailable());
      this.#active = [];
      this.#waiting.length = 0;
    };
    worker.on('error', disconnect);
    worker.on('exit', disconnect);
    await this.#send({ op: 'open' });
  }

  #send(command: Command) {
    if (!this.#worker || this.#closing) return Promise.reject<RecordedEdit[]>(unavailable());
    const result = Promise.withResolvers<RecordedEdit[]>();
    this.#waiting.push({ command, result });
    this.#schedule();
    return result.promise;
  }

  #schedule() {
    if (this.#scheduled || this.#active.length || !this.#waiting.length) return;
    this.#scheduled = true;
    setImmediate(() => {
      this.#scheduled = false;
      if (!this.#worker) return;
      this.#active = this.#waiting.splice(0, deferredBatch.rows);
      this.#worker.postMessage(this.#active.map(request => request.command));
    });
  }

  async record(userId: string, { chatId, messageId, editPts, parentId, rootId }: Reply, ready: boolean) {
    if (!isPositiveId(userId) || !isNegativeId(chatId) || !isTelegramMessageId(messageId) ||
        [editPts, parentId, rootId].some(id => id != null && !isTelegramMessageId(id))) throw Error('Invalid edit coordinates');
    const token = randomUUID();
    await this.#send({ op: 'record', token, userId, chatId, messageId, pts: editPts ?? null,
      parentId: parentId ?? null, rootId: rootId ?? null, ready });
    return token;
  }

  async retry(token: string) { await this.#send({ op: 'retry', token }); }
  async acknowledge(tokens: string[]) { await this.#send({ op: 'acknowledge', tokens }); }
  pending(userId: string, limit: number) { return this.#send({ op: 'pending', userId, limit }); }

  close() {
    if (!this.#worker) return Promise.resolve();
    return this.#closing ??= this.#send({ op: 'close' }).then(() => {});
  }
}
