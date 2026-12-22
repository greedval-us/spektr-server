import { matchKinds, telegramPages } from './limits.js';
import { isPositiveId, isRulePriority } from './validation.js';

const kinds = new Set(['', ...Object.values(matchKinds)]);
/** @param {unknown} value @returns {value is string} */
const validText = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0');

export const matchSortFields = /** @type {const} */ ([
  '', 'sentAt', 'detectedAt', 'priority', 'senderId', 'sender', 'chatTitle', 'kind', 'count', 'viewed',
]);

// A sorted page carries the exact last SQL key, even if the row is later edited or marked read.
/** @param {string} cursor @param {string} field */
function validCursor(cursor, field) {
  if (!field) return isPositiveId(cursor);
  if (!validText(cursor)) return false;
  try {
    /** @type {unknown} */
    const pair = JSON.parse(cursor);
    if (!Array.isArray(pair) || pair.length !== 2 || !isPositiveId(pair[0]) || !validText(pair[1])) return false;
    return ['sender', 'chatTitle', 'kind'].includes(field) || /^-?\d{1,20}(?:\.\d{1,6})?$/.test(pair[1]);
  } catch { return false; }
}

// Keep the wire values intact until the storage adapter converts them to SQL parameters.
/** @param {{ unreadOnly?: boolean, sortBy?: string, ascending?: boolean, search?: string, kind?: string, collection?: string, collections?: string[], minPriority?: string, beforeId?: string, limit?: number }} [input] */
export function parseMatchPage(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'invalidField' };
  const { unreadOnly = false, sortBy = '', ascending = false, search = '', kind = '', collection = '', collections = [], minPriority = '', beforeId = '', limit = 0 } = input;
  if (typeof unreadOnly !== 'boolean' || !validText(search) || !validText(collection) ||
      !Array.isArray(collections) || (collection && collections.length && collection !== collections[0]) ||
      !collections.every(name => validText(name) && name.length > 0) || !kinds.has(kind) ||
      !matchSortFields.some(field => field === sortBy) || typeof ascending !== 'boolean' ||
      (beforeId !== '' && !validCursor(beforeId, sortBy)) ||
      (minPriority !== '' && (typeof minPriority !== 'string' || !/^(0|[1-9]\d{0,9})$/.test(minPriority)
        || !isRulePriority(Number(minPriority))))) return { error: 'invalidField' };
  if (!Number.isInteger(limit) || limit < 0 || limit > telegramPages.maxSize) return { error: 'invalidPageSize' };
  return { value: {
    search, kind, collection, minPriority, beforeId, limit,
    ...(collections.length && { collections }), ...(unreadOnly && { unreadOnly }),
    ...(sortBy && { sortBy }), ...(ascending && { ascending }),
  } };
}
