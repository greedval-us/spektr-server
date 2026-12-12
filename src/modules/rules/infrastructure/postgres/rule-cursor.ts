import { failure } from '../../../../errors.js';
import { isPositiveId, isRulePriority } from '../../../../validation.js';

type Kind = 'phrase' | 'sender';
type Position = { priority: number; kind: Kind; id: string };
export type RuleCursor = Position & { revision: string };

// A cursor is local to one catalog revision and collection. IDs are always decimal
// strings, including Telegram IDs beyond the safe integer range of JavaScript.
export function encodeRuleCursor(revision: string, filter: string | null, row: Position): string {
  return ['r1', revision, filter ?? '', row.priority, row.kind, row.id].join(':');
}

export function parseRuleCursor(input: unknown, filter: string | null): RuleCursor | null {
  if (input === '' || input === undefined) return null;
  if (typeof input !== 'string') throw failure('INVALID_ARGUMENT');
  const [prefix, revision, collection, rank, kind, id, extra] = input.split(':');
  const priority = Number(rank);
  if (prefix !== 'r1' || extra !== undefined || collection !== (filter ?? '') ||
      !revision || (revision !== '0' && !isPositiveId(revision)) ||
      !isRulePriority(priority) || String(priority) !== rank ||
      (kind !== 'phrase' && kind !== 'sender') || !id || !isPositiveId(id)) throw failure('INVALID_ARGUMENT');
  return { revision, priority, kind, id };
}

// The mixed DESC/ASC order requires two ranges on the current source. Splitting
// them lets PostgreSQL seek by (priority, id) even with many equal priorities.
export function orderedRuleKeys(cursor: RuleCursor | null): string {
  const range = (kind: Kind, condition: string): string => {
    const table = kind === 'phrase' ? 'monitored_phrases' : 'monitored_telegram_users';
    const id = kind === 'phrase' ? 'id' : 'user_id';
    return `(SELECT ${id} AS id, '${kind}' AS kind, priority FROM ${table}
      WHERE ($1::bigint IS NULL OR collection_id = $1) ${condition}
      ORDER BY priority DESC, ${id} LIMIT ($2::bigint + $3::bigint))`;
  };
  if (!cursor) return [range('phrase', ''), range('sender', '')].join(' UNION ALL ');
  const id = cursor.kind === 'phrase' ? 'id' : 'user_id';
  return [
    range(cursor.kind, 'AND priority = $8::int AND ' + id + ' > $9::bigint'),
    range('phrase', 'AND priority < $8::int'),
    range('sender', cursor.kind === 'phrase' ? 'AND priority <= $8::int' : 'AND priority < $8::int'),
  ].join(' UNION ALL ');
}
