import { isTelegramMessageId } from './message.ts';
import type { BoundaryReason } from './boundary-registry.ts';

type Entry = { id: number; date: number };
export class CursorGuard<T extends Entry> {
  readonly #belongs: (entry: T) => boolean;
  readonly #start: number;

  constructor(start: number, belongs: (entry: T) => boolean) {
    this.#start = start;
    this.#belongs = belongs;
  }

  rejection(row: T | undefined, after: number): BoundaryReason | undefined {
    if (!row) return 'empty';
    if (!this.#belongs(row)) return 'wrong_peer';
    if (!isTelegramMessageId(row.id) || !Number.isInteger(row.date) || row.date <= 0) return 'invalid';
    if (row.date >= this.#start) return 'not_before';
    if (row.id <= after) return 'no_progress';
  }

  // Deleted IDs leave legitimate gaps. Never sort an inconsistent reply into a plausible checkpoint.
  page(rows: readonly T[], after: number, before = Infinity) {
    for (const row of rows) {
      if (!this.#belongs(row) || !isTelegramMessageId(row.id) || row.id <= after || row.id >= before ||
          !Number.isInteger(row.date) || row.date <= 0) throw Error('Invalid history page');
      after = row.id;
    }
  }
}
