import { maxTargetBatchEntries } from '../../../contracts/limits.js';
import { failure } from '../../../errors.js';
import { isOperationError, type BatchEntry, type ParsedReference } from '../domain/target.ts';
import { parseTargetReference } from '../domain/reference.ts';
import type { PendingBatch } from '../ports/repository.ts';

type Batch = { references: string[]; refreshMemberships?: boolean };
type Segment = { references: string[] } | { reference: string };
type ImportOperations = {
  add(input: { reference: string; refreshMemberships: boolean }): Promise<ImportEntry>;
  insertPending?(entries: BatchEntry[], cancelled: () => boolean): Promise<PendingBatch>;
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

function* singles(references: string[]) {
  for (const reference of references) yield { reference };
}

// Every spelling of a conflicting reference must take the normal route.
// Keep the order so an interrupted operation leaves its suffix untouched.
function* segments(references: string[], keys: (string | null)[], conflicts: ParsedReference[]) {
  const separate = new Set(conflicts.map(key));
  let start = 0;
  for (const [index, reference] of references.entries()) {
    const id = keys[index];
    if (!id || !separate.has(id)) continue;
    if (start < index) yield { references: references.slice(start, index) };
    yield { reference };
    start = index + 1;
  }
  if (start < references.length) yield { references: references.slice(start) };
}

type ImportEntry = { id: string; existing?: boolean };

function reply(entries: ImportEntry[], errorCode = '') {
  const duplicateIndexes = entries.flatMap((entry, index) => entry.existing ? [index] : []);
  return {
    targetIds: entries.map(entry => entry.id),
    errorCode,
    ...(duplicateIndexes.length ? { duplicateIndexes } : {}),
  };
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

  async #pending(references: string[], cancelled: () => boolean) {
    if (!this.#insertPending) return null;
    const { keys, entries } = plan(references);
    const rows = entries.length ? await this.#insertPending(entries, cancelled) : [];
    if (!rows) return null;
    if ('reconcile' in rows) return { groups: segments(references, keys, rows.reconcile) };
    const byKey = new Map(rows.map(row => [key(row), row]));
    const results = keys.map(id => (id && byKey.get(id)) || { id: '' });
    return { results, saved: rows.some(row => !row.existing) };
  }

  async *#reconcile(groups: Iterable<Segment>, cancelled: () => boolean) {
    for (const group of groups) {
      if ('reference' in group) {
        yield group;
        continue;
      }
      if (cancelled()) throw failure('CANCELLED');
      // Retry each contiguous run at most once. Another conflict or a
      // deadlock reverts to individual writes for just this run.
      const batch = await this.#pending(group.references, cancelled);
      if (batch?.results) yield batch;
      else yield* singles(group.references);
    }
  }

  run = async ({ references, refreshMemberships = false }: Batch, cancelled = () => false) => {
    if (!Array.isArray(references) || !references.length || references.length > maxTargetBatchEntries) {
      throw failure('INVALID_ARGUMENT');
    }
    if (cancelled()) throw failure('CANCELLED');
    const first = references.length > 1 ? await this.#pending(references, cancelled) : null;
    if (!first?.results) return this.#resume(first?.groups ?? singles(references), refreshMemberships, cancelled);
    if (first.saved) this.#refresh?.(refreshMemberships);
    return reply(first.results);
  };

  // Only report the committed prefix to the desktop importer. Errors from
  // a later batch never authorize replaying that batch as individual writes.
  async #resume(groups: Iterable<Segment>, refreshMemberships: boolean, cancelled: () => boolean) {
    const results: ImportEntry[] = [];
    try {
      for await (const item of this.#reconcile(groups, cancelled)) {
        if ('reference' in item) {
          if (cancelled()) throw failure('CANCELLED');
          const entry = await this.#single(item.reference, refreshMemberships);
          results.push(entry);
          if (entry.id && !entry.existing) refreshMemberships = false;
        } else {
          results.push(...item.results);
          if (item.saved) {
            this.#refresh?.(refreshMemberships);
            refreshMemberships = false;
          }
        }
      }
    } catch (error) {
      if (isOperationError(error) && error.code === 'CANCELLED' && cancelled()) throw error;
      return reply(results, isOperationError(error) ? error.code : 'INTERNAL');
    }
    return reply(results);
  }

  async #single(reference: string, refreshMemberships: boolean): Promise<ImportEntry> {
    try {
      return await this.#add({ reference, refreshMemberships });
    } catch (error) {
      if (isOperationError(error) && error.code === 'INVALID_ARGUMENT') return { id: '' };
      throw error;
    }
  }
}
