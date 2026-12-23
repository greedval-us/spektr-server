import type { PoolClient } from 'pg';
import { replyPageSize } from '../config/telegram.js';
import { clearance } from './join-clearance.js';

// Called only for a transition to membership, inside the snapshot transaction.
// Append to an existing recovery instead of issuing a second burst on the account.
export async function recoverJoinedReplies(db: PoolClient, account: string, userId: string, joined: string[]) {
  await db.query(`WITH clock AS (
    SELECT greatest(now(),max(retry_at)+interval '1 minute') AS first_slot
    FROM telegram_deferred_replies WHERE telegram_user_id=$2 AND attempts>=8
  ), batch AS (
    SELECT q.chat_id,q.message_id,q.revision,
      (row_number() OVER (ORDER BY q.message_id,q.chat_id)-1)/$4::bigint AS slot
    FROM telegram_deferred_replies q
    JOIN telegram_accounts a ON a.telegram_user_id=q.telegram_user_id AND a.account=$1
    JOIN telegram_membership_snapshots s ON s.account=a.account AND s.telegram_user_id=a.telegram_user_id
    JOIN telegram_memberships m ON m.account=a.account AND m.chat_id=q.chat_id
    LEFT JOIN telegram_source_modes o ON o.account=a.account AND o.telegram_user_id=q.telegram_user_id AND o.chat_id=q.chat_id
    LEFT JOIN chat_capture_settings c ON c.account=a.account AND c.telegram_user_id=q.telegram_user_id AND c.chat_id=q.chat_id
    WHERE q.telegram_user_id=$2 AND q.chat_id=ANY($3::bigint[])
      AND q.last_reason<>'before_join'
      AND ((q.retry_at IS NULL AND q.attempts>=8)
        OR (q.last_reason='access' AND q.retry_at<=now() AND q.attempts<8)
        OR (q.attempts<8 AND q.last_reason IN ('unknown','unresolved','access','missing',
          'root_missing','root_restricted','root_unverified','queued')
          AND EXISTS (SELECT 1 FROM telegram_join_targets t
            WHERE t.account=a.account AND t.chat_id=q.chat_id
              AND t.status IN ('awaiting_approval','joined','already_member'))))
      AND NOT coalesce(c.paused,false) AND coalesce(o.mode,'all')<>'off' AND ${clearance}
  )
  UPDATE telegram_deferred_replies q SET revision=DEFAULT, review_pending=false,
    retry_at=clock.first_slot+batch.slot*interval '1 minute'
  FROM batch,clock WHERE q.telegram_user_id=$2 AND q.chat_id=batch.chat_id
    AND q.message_id=batch.message_id AND q.revision=batch.revision`,
  [account, userId, joined, replyPageSize]);
}
