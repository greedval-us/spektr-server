import { maxTargetBatchEntries } from '../../../contracts/limits.js';
import { failure } from '../../../errors.js';
import { isOperationError, type BatchEntry, type ParsedReference } from '../domain/target.ts';
import { parseTargetReference } from '../domain/reference.ts';

type Saved = ParsedReference & { id: string };
type Batch = { references: string[]; refreshMemberships?: boolean };
type ImportOperations = {
  add(input: { reference: string; refreshMemberships: boolean }): Promise<{ id: string }>;
  insertPending?(entries: BatchEntry[], cancelled: () => boolean): Promise<Saved[] | null>;
  refresh?(force: boolean): void;
};

const key = (item: ParsedReference) => item.kind + ':' + item.value;

function plan(references: string[]) {
  const unique = new Map<string, BatchEntry>();
  const keys = references.map((reference, ordinal) => {
    try {
      const entry = parseTargetReference(reference);
      const id = key(entry);
      if (!unique.has(id)) unique.set(id, { ...entry, ordinal });
      return id;
    } catch (error) {
      if (!isOperationError(error) || error.code !== 'INVALID_ARGUMENT') throw error;
      return null;
    }
  });
  return { keys, entries: [...unique.values()] };
}

export class TargetBatchImporter {
  readonly #add: ImportOperations['add'];
  readonly #insertPending: ImportOperations['insertPending'];
  readonly #refresh: ImportOperations['refresh'];

  constructor({ add, insertPending, refresh }: ImportOperations) {
    this.#add = add;
    this.#insertPending = insertPending;
    this.#refresh = refresh;
  }

  run = async ({ references, refreshMemberships = false }: Batch, cancelled = () => false) => {
    if (!Array.isArray(references) || !references.length || references.length > maxTargetBatchEntries) {
      throw failure('INVALID_ARGUMENT');
    }
    if (cancelled()) throw failure('CANCELLED');
    if (this.#insertPending && references.length > 1) {
      const { keys, entries } = plan(references);
      if (!entries.length) return { targetIds: keys.map(() => ''), errorCode: '' };
      const rows = await this.#insertPending(entries, cancelled);
      if (rows) {
        this.#refresh?.(refreshMemberships);
        const ids = new Map(rows.map(row => [key(row), row.id]));
        return { targetIds: keys.map(id => id ? (ids.get(id) ?? '') : ''), errorCode: '' };
      }
    }
    // Publish only committed IDs. Stop at the first operational error to
    // keep the unsent suffix retryable by the desktop client.
    const targetIds: string[] = [];
    for (const reference of references) {
      if (cancelled()) throw failure('CANCELLED');
      try {
        const target = await this.#add({ reference, refreshMemberships });
        targetIds.push(target.id);
        refreshMemberships = false;
      } catch (error) {
        if (!isOperationError(error) || error.code !== 'INVALID_ARGUMENT') {
          return { targetIds, errorCode: isOperationError(error) ? error.code : 'INTERNAL' };
        }
        targetIds.push('');
      }
    }
    return { targetIds, errorCode: '' };
  };
}
