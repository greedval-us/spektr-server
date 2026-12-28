import type { Pool } from 'pg';
import { replyAttemptLimit, reviewableReasons } from '../../domain/reply-disposition.ts';
import type { ReplyRow } from './reply-selection.ts';

// One reserved review per sweep. Claim by revision and leave a normal due marker on crash.
export async function reviewOne(pool: Pool, userId: string, members: string[]) {
  const { rows } = await pool.query<ReplyRow>(
    `WITH candidate AS (
      SELECT q.revision, q.chat_id, q.message_id FROM telegram_deferred_replies q
      JOIN telegram_accounts a USING(telegram_user_id)
      JOIN telegram_membership_snapshots s USING(account,telegram_user_id)
      JOIN telegram_memberships m ON m.account=s.account AND m.chat_id=q.chat_id
      LEFT JOIN chat_capture_settings c ON c.account=s.account AND c.telegram_user_id=$1 AND c.chat_id=q.chat_id
      LEFT JOIN telegram_source_modes o ON o.account=s.account AND o.telegram_user_id=$1 AND o.chat_id=q.chat_id
      WHERE q.telegram_user_id=$1 AND q.chat_id=ANY($2::bigint[]) AND NOT coalesce(c.paused,false)
        AND coalesce(o.mode,'all')<>'off' AND q.last_reason=ANY($3::text[])
        AND NOT q.safety_reviewed AND q.attempts>=${replyAttemptLimit} AND q.retry_at IS NULL AND NOT q.review_pending
        AND q.checked_at <= now()-interval '24 hours'
        AND NOT EXISTS (SELECT FROM telegram_reply_archives x WHERE x.telegram_user_id=$1 AND x.chat_id=q.chat_id)
        AND NOT EXISTS (SELECT FROM telegram_join_targets t WHERE t.account=a.account AND t.chat_id=q.chat_id
          AND t.status='awaiting_approval')
      ORDER BY q.checked_at,q.message_id LIMIT 1 FOR UPDATE OF q SKIP LOCKED
    )
    UPDATE telegram_deferred_replies q SET revision=DEFAULT,safety_reviewed=true,retry_at=now()
    FROM candidate c WHERE q.telegram_user_id=$1 AND q.revision=c.revision
      AND q.chat_id=c.chat_id AND q.message_id=c.message_id
    RETURNING q.chat_id::text AS "chatId",q.message_id AS "messageId",q.revision::text,q.attempts,q.edited,q.edit_pts AS "editPts"`,
    [userId,members,reviewableReasons]);
  return rows;
}
