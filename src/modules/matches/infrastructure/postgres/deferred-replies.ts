import type { Pool } from 'pg';

import type { Reply, ReplyQueue } from '../../ports/history.ts';

export class DeferredReplies implements ReplyQueue {
  readonly #pool: Pool;
  constructor(pool: Pool) { this.#pool = pool; }

  async enqueue(userId: string, item: Reply) {
    await this.#pool.query(`INSERT INTO telegram_deferred_replies (telegram_user_id, chat_id, message_id, edited)
      VALUES ($1,$2,$3,$4) ON CONFLICT (telegram_user_id,chat_id,message_id)
      DO UPDATE SET edited=true, attempts=0, retry_at=now() WHERE excluded.edited`,
    [userId, item.chatId, item.messageId, item.edited ?? false]);
  }

  async due(userId: string) {
    const { rows } = await this.#pool.query<Reply>(`SELECT chat_id::text AS "chatId", message_id AS "messageId", edited
      FROM telegram_deferred_replies WHERE telegram_user_id=$1 AND retry_at <= now()
      ORDER BY retry_at, chat_id, message_id LIMIT 12`, [userId]);
    return rows.map(row => row.edited ? row : { chatId: row.chatId, messageId: row.messageId });
  }

  async settle(userId: string, item: Reply, resolved: boolean | null) {
    const sql = resolved === null ? "UPDATE telegram_deferred_replies SET retry_at=now()+interval '15 minutes'" :
      resolved ? 'DELETE FROM telegram_deferred_replies' :
      `UPDATE telegram_deferred_replies SET attempts=attempts+1,
        retry_at=CASE WHEN attempts < 7 THEN now() + interval '5 minutes' * power(2, attempts) END`;
    await this.#pool.query(sql + ' WHERE telegram_user_id=$1 AND chat_id=$2 AND message_id=$3',
      [userId, item.chatId, item.messageId]);
  }
}
