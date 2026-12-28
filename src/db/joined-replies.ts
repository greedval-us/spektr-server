import { replyAccess } from './reply-access.ts';
import type { PoolClient } from 'pg';
import { replyPageSize } from '../config/telegram.js';
import { clearance } from './join-clearance.js';

// Called only for a transition to membership, inside the snapshot transaction.
// Append to an existing recovery instead of issuing a second burst on the account.
export async function recoverJoinedReplies(db: PoolClient, account: string, userId: string, joined: string[]) {
  await db.query(`WITH ${replyAccess('user')}, clock AS (
    SELECT greatest(now(),max(retry_at)+interval '1 minute') AS first_slot
    FROM telegram_reply_schedule q JOIN reply_access access USING(telegram_user_id,chat_id)
    WHERE q.archive_state IS NULL AND q.attempts>=8 AND q.retry_at>now() AND access.access='active'
  ), batch AS (
    SELECT q.chat_id,q.message_id,q.revision,
      (row_number() OVER (ORDER BY q.message_id,q.chat_id)-1)/$4::bigint AS slot
    FROM telegram_reply_schedule q
    JOIN telegram_accounts a ON a.telegram_user_id=q.telegram_user_id AND a.account=$1
    JOIN reply_access access ON access.telegram_user_id=q.telegram_user_id AND access.chat_id=q.chat_id
    WHERE q.telegram_user_id=$2 AND q.chat_id=ANY($3::bigint[]) AND access.member AND access.access='active'
      AND q.archive_state IS NULL
      AND NOT EXISTS (SELECT FROM telegram_suspended_replies r WHERE r.telegram_user_id=q.telegram_user_id
        AND r.chat_id=q.chat_id AND r.message_id=q.message_id AND r.superseded_at IS NULL)
      AND ((q.retry_at IS NULL AND q.attempts>=8)
        OR q.retry_at<=now()
        OR (q.attempts<8 AND q.last_reason IN ('unknown','unresolved','access','missing',
          'root_missing','root_unverified','queued')
          AND EXISTS (SELECT 1 FROM telegram_join_targets t
            WHERE t.account=a.account AND t.chat_id=q.chat_id
              AND t.status IN ('awaiting_approval','joined','already_member'))))
      AND ${clearance}
  )
  UPDATE telegram_deferred_replies q SET revision=DEFAULT, review_pending=false,
    retry_at=clock.first_slot+batch.slot*interval '1 minute'
  FROM batch,clock WHERE q.telegram_user_id=$2 AND q.chat_id=batch.chat_id
    AND q.message_id=batch.message_id AND q.revision=batch.revision`,
  [account, userId, joined, replyPageSize]);
}
