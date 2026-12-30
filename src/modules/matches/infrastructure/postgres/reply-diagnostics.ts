import type { Pool } from 'pg';
import { replyAttemptLimit } from '../../domain/reply-disposition.ts';
import { admitted, fields, scope, type ReplyRow } from './reply-selection.ts';

const confirmedMember = `chat_id IN (
  SELECT m.chat_id FROM telegram_accounts a
  JOIN telegram_membership_snapshots s USING(account,telegram_user_id)
  JOIN telegram_memberships m USING(account)
  WHERE a.telegram_user_id=$1
)`;

export const currentDiagnosis = `${confirmedMember} AND EXISTS (
  SELECT FROM telegram_reply_diagnostics
  WHERE telegram_user_id=$1 AND chat_id=$2 AND message_id=$3 AND revision=$4 AND version=35 AND leased
)`;

// Release the batch slot, keeping the retry delay and the original evidence.
// A failed request is neither a new observation nor proof of message absence.
export const releaseDiagnosis = `UPDATE telegram_reply_diagnostics SET leased=false
  WHERE telegram_user_id=$1 AND chat_id=$2 AND message_id=$3 AND revision=$4 AND version=35 AND leased`;

// Only an independent second miss of the message itself can archive a marker.
// The foreign key retires this lease in the same statement as the move.
export const archiveMissing = `WITH missing AS (
  DELETE FROM telegram_deferred_replies q
  WHERE telegram_user_id=$1 AND chat_id=$2 AND message_id=$3 AND revision=$4
    AND last_reason='missing' AND check_stage='message' AND check_result='message_missing'
    AND checked_at IS NOT NULL AND telegram_error IS NULL
    AND ${currentDiagnosis} AND ${admitted}
  RETURNING q AS item
)
INSERT INTO telegram_unavailable_messages(telegram_user_id,chat_id,message_id,revision,item)
SELECT $1,$2,$3,$4,item FROM missing`;

// Keep these leases out of the ordinary retry schedule. A crash or timeout
// must never make member-only diagnostics eligible for visitor previews.
export async function diagnoseReplies(pool: Pool, userId: string, members: string[], space: number) {
  const { rows } = await pool.query<ReplyRow>(`WITH eligible AS MATERIALIZED (
    SELECT q.*, d.available_at FROM (
      SELECT telegram_user_id, chat_id, message_id, revision, dependency_id ${scope}
        AND ${confirmedMember} AND chat_id=ANY($2::bigint[])
        AND safety_reviewed AND attempts>=${replyAttemptLimit} AND retry_at IS NULL AND NOT review_pending
    ) q JOIN telegram_reply_diagnostics d USING(telegram_user_id,chat_id,message_id,revision)
    WHERE d.version=35 AND d.available_at<=now()
      AND NOT EXISTS (SELECT FROM telegram_reply_diagnostics busy
        JOIN telegram_deferred_replies USING(telegram_user_id,chat_id,message_id,revision)
        WHERE busy.telegram_user_id=$1 AND busy.version=35 AND busy.leased AND busy.available_at>now())
      -- Same negative-root cooldown as 060, including siblings outside this upgrade.
      AND NOT EXISTS (
        SELECT FROM telegram_deferred_replies r
        WHERE r.telegram_user_id=$1 AND r.chat_id=q.chat_id AND r.root_message_id=q.dependency_id
          AND r.root_message_id<r.message_id AND r.last_reason IN ('root_missing','root_unverified')
          AND r.check_result IS DISTINCT FROM 'limited' AND r.checked_at>now()-interval '5 minutes'
      )
  ), head AS (
    SELECT chat_id,dependency_id FROM eligible ORDER BY available_at, message_id, chat_id LIMIT 1
  ), batch AS (
    SELECT e.* FROM eligible e JOIN head h ON h.chat_id=e.chat_id
      AND h.dependency_id IS NOT DISTINCT FROM e.dependency_id
    -- Competing readers must pick the same revisions. Only the first UPDATE
    -- succeeds, so a second reader cannot skip ahead to the next siblings.
    ORDER BY e.available_at,e.message_id LIMIT $3
  ), claimed AS (
    UPDATE telegram_deferred_replies q SET revision=DEFAULT
    FROM batch b WHERE q.telegram_user_id=$1 AND q.chat_id=b.chat_id
      AND q.message_id=b.message_id AND q.revision=b.revision
    RETURNING q.chat_id,q.message_id,q.revision,q.attempts,q.edited,q.edit_pts,q.root_message_id,b.revision AS prior
  ), leased AS (
    UPDATE telegram_reply_diagnostics d SET revision=c.revision, leased=true, available_at=now()+interval '5 minutes'
    FROM claimed c WHERE d.telegram_user_id=$1 AND d.chat_id=c.chat_id
      AND d.message_id=c.message_id AND d.revision=c.prior
    RETURNING c.*
  ) ${fields}, true AS diagnostic FROM leased ORDER BY message_id`, [userId,members,Math.min(4,space)]);
  return rows;
}
