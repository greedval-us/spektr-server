import type { Pool } from 'pg';
import { isTelegramMessageId } from '../../domain/message.ts';

const tables = {
  history: ['telegram_history_cursors','telegram_user_id','chat_id','topic_id'],
  discussion: ['telegram_discussion_cursors','telegram_user_id','channel_id','group_id'],
  thread: ['telegram_discussion_threads','telegram_user_id','channel_id','group_id','post_id'],
} as const;

// A stale reader must not recreate a removed checkpoint or confirm another reader's interval.
export async function commitCursor(pool: Pool, kind: keyof typeof tables, key: (string|number)[],
  cursor: number, expected?: number) {
  const [table,...columns] = tables[kind];
  if ((!isTelegramMessageId(cursor) && cursor !== 0) || (expected !== undefined && cursor < expected))
    throw Error('Invalid collection checkpoint');
  const params = columns.map((_,i) => '$' + (i+1));
  const target = '$' + (columns.length+1);
  const match = columns.map((col,i) => col+'='+params[i]).join(' AND ');
  if (expected !== undefined && (expected > 0 || kind === 'discussion')) {
    const result = await pool.query(`UPDATE ${table} SET cursor=${target}
      WHERE ${match} AND cursor=$${columns.length+2}`, [...key,cursor,expected]);
    if (!result.rowCount) throw Error('Stale collection checkpoint');
    return;
  }
  const fields = columns.join(',');
  const result = await pool.query(`INSERT INTO ${table} AS h (${fields},cursor)
    VALUES (${params.join(',')},${target}) ON CONFLICT (${fields})
    DO UPDATE SET cursor=excluded.cursor WHERE ${expected === undefined ? 'h.cursor < excluded.cursor' : 'h.cursor=0'}`,
  [...key,cursor]);
  if (expected !== undefined && !result.rowCount) throw Error('Stale collection checkpoint');
}
