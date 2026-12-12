import { maxTargetBatchEntries } from '../config/telegram.js';
import { failure, operationCodes } from './model.js';
import { parseTargetReference } from '../telegram/target-reference.js';

const key = item => item.kind + ':' + item.value;

function plan(references) {
  const unique = new Map();
  const keys = references.map((reference, ordinal) => {
    try {
      const entry = parseTargetReference(reference);
      const id = key(entry);
      if (!unique.has(id)) unique.set(id, { ...entry, ordinal });
      return id;
    } catch (error) {
      if (error.code !== 'INVALID_ARGUMENT') throw error;
      return null;
    }
  });
  return { keys, entries: [...unique.values()] };
}

export class TargetBatchImporter {
  #add;
  #insertPending;
  #refresh;

  constructor({ add, insertPending, refresh }) {
    this.#add = add;
    this.#insertPending = insertPending;
    this.#refresh = refresh;
  }

  run = async ({ references, refreshMemberships = false }, cancelled = () => false) => {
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
        return { targetIds: keys.map(id => ids.get(id) ?? ''), errorCode: '' };
      }
    }
    // Publish only committed IDs. Stop at the first operational error to
    // keep the unsent suffix retryable by the desktop client.
    const targetIds = [];
    for (const reference of references) {
      if (cancelled()) throw failure('CANCELLED');
      try {
        const target = await this.#add({ reference, refreshMemberships });
        targetIds.push(target.id);
        refreshMemberships = false;
      } catch (error) {
        if (error.code !== 'INVALID_ARGUMENT') {
          return { targetIds, errorCode: operationCodes.has(error.code) ? error.code : 'INTERNAL' };
        }
        targetIds.push('');
      }
    }
    return { targetIds, errorCode: '' };
  };
}
