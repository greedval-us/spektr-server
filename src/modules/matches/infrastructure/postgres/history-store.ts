import { DeferredReplies } from './deferred-replies.ts';
import { historyKey } from '../../domain/history-position.ts';
import type { Pool } from 'pg';
import type { HistoryStore, ReplyQueue, Visitor } from '../../ports/history.ts';
import { targetStatus } from '../../../../contracts/targets.js';
import { clearance } from '../../../../db/join-clearance.js';

const readableStatuses = [targetStatus.failed, targetStatus.awaitingApproval];
function visitorParams(account: string, userId: string) {
  return [account, userId, readableStatuses, targetStatus.joining];
}

// Never discover targets by handle alone. The join worker pins the peer before submitting a join.
const visitors = `
  SELECT t.id::text, t.chat_id::text AS "chatId", t.target_kind AS kind, t.target_value AS value,
    floor(extract(epoch FROM t.created_at))::int AS since
  FROM telegram_join_targets t JOIN telegram_accounts a ON a.account = t.account
  WHERE t.account = $1 AND a.telegram_user_id = $2 AND t.target_kind IN ('username', 'invite_hash')
    AND t.chat_id IS NOT NULL AND (t.status = ANY($3::text[])
      OR (t.status = $4 AND t.join_failures > 0))
    AND ${clearance}`;

export function createHistoryStore(pool: Pool, deferred: ReplyQueue = new DeferredReplies(pool)): HistoryStore {
  return {
    deferred,
    async snapshot(account, userId, start) {
      await pool.query(`INSERT INTO telegram_history_starts (telegram_user_id, started_at)
        VALUES ($1, to_timestamp($2)) ON CONFLICT DO NOTHING`, [userId, start]);
      const { rows: [identity] } = await pool.query<{ started_at: Date; last_history_chat: string | null; last_discussion_id: string | null }>(
        'SELECT started_at, last_history_chat::text, last_discussion_id::text FROM telegram_history_starts WHERE telegram_user_id = $1', [userId]);
      if (!identity) throw Error('Missing history identity');
      const { rows } = await pool.query<{ chat_id: string; topic_id: number; cursor: number }>(
        `SELECT chat_id::text, topic_id, cursor
         FROM telegram_history_cursors WHERE telegram_user_id = $1`, [userId]);
      const targets = await pool.query<Visitor>(visitors, visitorParams(account, userId));
      return { startedAt: Math.floor(identity.started_at.getTime() / 1000), lastDiscussionId: identity.last_discussion_id,
        lastHistoryChat: identity.last_history_chat,
        visitors: targets.rows, cursors: new Map(rows.map(row => [historyKey(row.chat_id, row.topic_id), row.cursor])) };
    },
    async saveHistoryPosition(userId, chatId) {
      await pool.query('UPDATE telegram_history_starts SET last_history_chat=$2 WHERE telegram_user_id=$1', [userId, chatId]);
    },
    async saveDiscussionPosition(userId, channelId) {
      await pool.query(`UPDATE telegram_history_starts SET last_discussion_id = $2
        WHERE telegram_user_id = $1 AND last_discussion_id IS DISTINCT FROM $2`, [userId, channelId]);
    },
    async eligible(account, userId, target) {
      const result = await pool.query(visitors + ' AND t.id = $5 AND t.chat_id = $6 AND t.target_value = $7 AND t.target_kind = $8',
        [...visitorParams(account, userId), target.id, target.chatId, target.value, target.kind]);
      return result.rowCount === 1;
    },
    async advance(userId, chatId, topic, cursor) {
      await pool.query(`INSERT INTO telegram_history_cursors AS h (telegram_user_id, chat_id, topic_id, cursor)
        VALUES ($1, $2, $3, $4) ON CONFLICT (telegram_user_id, chat_id, topic_id)
        DO UPDATE SET cursor = excluded.cursor WHERE h.cursor < excluded.cursor`, [userId, chatId, topic, cursor]);
    },
  };
}
