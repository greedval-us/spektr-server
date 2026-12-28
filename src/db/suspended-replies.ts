import type { PoolClient } from 'pg';

// Move late deliveries too, including those queued just before a chat returns.
// Telegram identity remains stable across a change of session name.
export async function archiveReplies(db: PoolClient, account: string, userId: string) {
  await db.query(`
    WITH saved AS (
      INSERT INTO telegram_suspended_replies (telegram_user_id,chat_id,message_id,revision,item,diagnostic)
      SELECT q.telegram_user_id,q.chat_id,q.message_id,q.revision,q,d
      FROM telegram_deferred_replies q JOIN telegram_unavailable_groups g USING(telegram_user_id,chat_id)
      LEFT JOIN telegram_reply_diagnostics d ON (d.telegram_user_id,d.chat_id,d.message_id,d.revision)
        =(q.telegram_user_id,q.chat_id,q.message_id,q.revision)
      JOIN telegram_accounts a ON a.telegram_user_id=g.telegram_user_id
      WHERE a.account=$1 AND g.telegram_user_id=$2 AND g.archived_at IS NOT NULL AND g.missing_since IS NOT NULL
      FOR UPDATE OF q
      RETURNING telegram_user_id,chat_id,message_id,revision
    )
    DELETE FROM telegram_deferred_replies q USING saved s
      WHERE (q.telegram_user_id,q.chat_id,q.message_id,q.revision)=(s.telegram_user_id,s.chat_id,s.message_id,s.revision)`,
  [account,userId]);
}

export async function restoreReplies(db: PoolClient, userId: string, chats: string[]) {
  const params = [userId,chats];
  // A replay may have a newer DB revision but older Telegram PTS. Keep the
  // original attempt count for duplicate deliveries with identical PTS.
  // An in-flight diagnostic from before the loss of access cannot commit on return.
  await db.query(`
    WITH latest AS (
      SELECT DISTINCT ON (chat_id,message_id) item FROM telegram_suspended_replies
      WHERE telegram_user_id=$1 AND chat_id=ANY($2::bigint[]) AND superseded_at IS NULL
      ORDER BY chat_id,message_id,(item).edited DESC,(item).edit_pts DESC NULLS LAST,
        CASE WHEN (item).edited AND (item).edit_pts IS NULL THEN revision END DESC,revision
    ), restored AS (
      INSERT INTO telegram_deferred_replies SELECT (item).* FROM latest
      ON CONFLICT DO NOTHING RETURNING telegram_user_id,chat_id,message_id,revision
    ), moved AS (
      DELETE FROM telegram_suspended_replies s USING restored r
      WHERE (s.telegram_user_id,s.chat_id,s.message_id,s.revision)=(r.telegram_user_id,r.chat_id,r.message_id,r.revision)
      RETURNING s.diagnostic
    )
    INSERT INTO telegram_reply_diagnostics (telegram_user_id,chat_id,message_id,revision,version,available_at)
    SELECT (diagnostic).telegram_user_id,(diagnostic).chat_id,(diagnostic).message_id,
      (diagnostic).revision,(diagnostic).version,(diagnostic).available_at
    FROM moved WHERE diagnostic IS DISTINCT FROM NULL`,
  params);
  await db.query(`UPDATE telegram_suspended_replies SET superseded_at=clock_timestamp()
    WHERE telegram_user_id=$1 AND chat_id=ANY($2::bigint[]) AND superseded_at IS NULL`,
  params);
}
