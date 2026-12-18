import { DeferredReplies } from './deferred-replies.ts';
import { historyKey } from '../../domain/history-position.ts';
import type { Pool } from 'pg';
import type { HistoryStore, ReplyQueue, Visitor } from '../../ports/history.ts';
import { targetStatus } from '../../../../contracts/targets.js';
import { clearance } from '../../../../db/join-clearance.js';

// A submitted application is not permission to scan history, even for public peers.
function visitorParams(account: string, userId: string) {
  return [account, userId, targetStatus.failed, targetStatus.joining];
}

// Never discover targets by handle alone. The join worker pins the peer before submitting a join.
const visitors = `
  SELECT t.id::text, t.chat_id::text AS "chatId", t.target_kind AS kind, t.target_value AS value,
    floor(extract(epoch FROM t.created_at))::int AS since
  FROM telegram_join_targets t JOIN telegram_accounts a ON a.account = t.account
  WHERE t.account = $1 AND a.telegram_user_id = $2 AND t.target_kind IN ('username', 'invite_hash')
    AND t.chat_id IS NOT NULL AND (t.status = $3
      OR (t.status = $4 AND t.join_failures > 0))
    AND NOT t.approval_check_failed AND t.approval_requested_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM telegram_join_targets pending
      WHERE pending.account=t.account AND pending.chat_id=t.chat_id AND pending.status='awaiting_approval')
    AND ${clearance}`;

type Position = { chat_id: string; topic_id: number | null; value: number };

// Load one boundary per source alongside the cursors, never per message or topic.
// Account names can be reused. Only accept data for the verified identity.
async function readPositions(pool: Pool, account: string, userId: string) {
  const { rows } = await pool.query<Position>(`
    SELECT chat_id::text, topic_id, cursor AS value
    FROM telegram_history_cursors WHERE telegram_user_id = $1
    UNION ALL
    SELECT m.chat_id::text, NULL, floor(extract(epoch FROM m.monitoring_started_at))::int
    FROM telegram_memberships m JOIN telegram_membership_snapshots s USING (account)
    WHERE m.account = $2 AND s.telegram_user_id = $1 AND m.monitoring_started_at IS NOT NULL
    UNION ALL
    SELECT t.chat_id::text, NULL, floor(extract(epoch FROM greatest(t.created_at, t.assigned_from_queue_at)))::int
    FROM telegram_join_targets t JOIN telegram_accounts a USING (account)
    WHERE t.account = $2 AND a.telegram_user_id = $1 AND t.chat_id IS NOT NULL AND t.status <> 'left'`,
  [userId, account]);
  const starts = new Map<string, number>();
  const cursors = new Map<string, number>();
  for (const { chat_id: id, topic_id: topic, value } of rows) {
    if (topic === null) starts.set(id, Math.max(starts.get(id) ?? 0, value));
    else cursors.set(historyKey(id, topic), value);
  }
  return { starts, cursors };
}

export function createHistoryStore(pool: Pool, deferred: ReplyQueue = new DeferredReplies(pool)): HistoryStore {
  return {
    deferred,
    async snapshot(account, userId, start) {
      await pool.query(`INSERT INTO telegram_history_starts (telegram_user_id, started_at)
        VALUES ($1, to_timestamp($2)) ON CONFLICT DO NOTHING`, [userId, start]);
      const { rows: [identity] } = await pool.query<{ started_at: Date; last_history_chat: string | null; last_discussion_id: string | null }>(
        'SELECT started_at, last_history_chat::text, last_discussion_id::text FROM telegram_history_starts WHERE telegram_user_id = $1', [userId]);
      if (!identity) throw Error('Missing history identity');
      const positions = await readPositions(pool, account, userId);
      const targets = await pool.query<Visitor>(visitors, visitorParams(account, userId));
      return { startedAt: Math.floor(identity.started_at.getTime() / 1000), lastDiscussionId: identity.last_discussion_id,
        lastHistoryChat: identity.last_history_chat,
        visitors: targets.rows, ...positions };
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
