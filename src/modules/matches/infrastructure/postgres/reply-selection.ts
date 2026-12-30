import { missingMembership, unconfirmedApproval } from '../../../../db/reply-access.ts';
import { replyPageSize } from '../../../../config/telegram.js';
import { replyAttemptLimit } from '../../domain/reply-disposition.ts';
import type { PendingReply } from '../../ports/history.ts';

export type ReplyRow = Omit<PendingReply, 'editPts' | 'rootId'> & {
  attempts: number; editPts: number | null; rootId: number | null;
};

export const fields = `SELECT chat_id::text AS "chatId", message_id AS "messageId",
  revision::text, attempts, edited, edit_pts AS "editPts", root_message_id AS "rootId"`;
// Recheck the database even for a stale dialog list or an in-flight Telegram RPC.
// A fresh membership snapshot can confirm admission ahead of the approval worker.
export const admitted = `last_reason NOT IN ('before_join','root_restricted') AND chat_id NOT IN (
  SELECT chat_id FROM telegram_reply_archives WHERE telegram_user_id=$1
  UNION ALL
  SELECT chat_id FROM telegram_source_modes JOIN telegram_accounts USING(account,telegram_user_id)
  WHERE telegram_user_id=$1 AND mode='off'
  UNION ALL
  SELECT chat_id FROM chat_capture_settings JOIN telegram_accounts USING(account,telegram_user_id)
  WHERE telegram_user_id=$1 AND paused
  UNION ALL
  SELECT t.chat_id FROM telegram_join_targets t JOIN telegram_accounts a USING(account)
  WHERE a.telegram_user_id=$1 AND t.chat_id IS NOT NULL AND (${unconfirmedApproval} OR ${missingMembership})
)`;
export const scope = 'FROM telegram_reply_schedule WHERE telegram_user_id=$1 AND ' + admitted;
export const due = scope + ' AND retry_at <= now() AND scheduled_at <= now()';
export const oldest = 'ORDER BY scheduled_at, retry_at, chat_id, message_id';

export function replySelection(userId: string, priority?: ReadonlySet<string>, readable?: ReadonlySet<string>) {
  const values: (string | string[])[] = [userId];
  if (priority?.size) values.push([...priority]);
  const available = readable
    ? scope + ' AND ((retry_at <= now() AND scheduled_at <= now()) OR (review_pending AND retry_at IS NULL))' +
      ' AND chat_id=ANY($' + values.push([...readable]) + '::bigint[])'
    : due;
  // Compute access and the shared root deadline once, before reserving slots.
  const reserve = (filter: string, limit = 1) =>
    `SELECT * FROM eligible WHERE ${filter} ${oldest} LIMIT ${limit}`;
  const reserves = [
    ...(priority?.size ? [reserve('chat_id=ANY($2::bigint[])', 4)] : []),
    ...(readable ? [reserve('review_pending AND retry_at IS NULL')] : []),
    reserve("last_reason IN ('transient','paused','request_failed') AND retry_at IS NOT NULL"),
    reserve("last_reason='access' AND retry_at IS NOT NULL"),
    reserve(`attempts>=${replyAttemptLimit} AND retry_at IS NOT NULL`),
  ];
  const selection = `WITH eligible AS MATERIALIZED (
      SELECT chat_id, message_id, revision, attempts, edited, edit_pts, root_message_id, scheduled_at, retry_at, last_reason, review_pending
      ${available}
    ), reserved AS ((${reserves.join(') UNION (')})),
    batch AS (SELECT * FROM reserved UNION (SELECT * FROM eligible ${oldest} LIMIT ${replyPageSize}))
    ${fields} FROM batch ORDER BY (chat_id,message_id) IN (SELECT chat_id,message_id FROM reserved) DESC,
    scheduled_at, retry_at, chat_id, message_id LIMIT ${replyPageSize}`;
  return { selection, values };
}
