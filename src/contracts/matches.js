import { matchKinds, telegramPages } from './limits.js';
import { isPositiveId, isRulePriority } from './validation.js';

const kinds = new Set(['', ...Object.values(matchKinds)]);
/** @param {unknown} value @returns {value is string} */
const validText = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0');

// Keep the wire values intact until the storage adapter converts them to SQL parameters.
/** @param {{ search?: string, kind?: string, collection?: string, minPriority?: string, beforeId?: string, limit?: number }} [input] */
export function parseMatchPage(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'invalidField' };
  const { search = '', kind = '', collection = '', minPriority = '', beforeId = '', limit = 0 } = input;
  if (!validText(search) || !validText(collection) || !kinds.has(kind) ||
      (beforeId !== '' && !isPositiveId(beforeId)) ||
      (minPriority !== '' && (typeof minPriority !== 'string' || !/^(0|[1-9]\d{0,9})$/.test(minPriority)
        || !isRulePriority(Number(minPriority))))) return { error: 'invalidField' };
  if (!Number.isInteger(limit) || limit < 0 || limit > telegramPages.maxSize) return { error: 'invalidPageSize' };
  return { value: { search, kind, collection, minPriority, beforeId, limit } };
}
