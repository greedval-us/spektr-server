import { replyPageSize } from '../../../../config/telegram.js';
import { replyAttemptLimit } from '../../domain/reply-disposition.ts';
import type { PendingReply } from '../../ports/history.ts';

export type ReplyRow = Omit<PendingReply, 'editPts'> & { attempts: number; editPts: number | null };

export const fields = `SELECT chat_id::text AS "chatId", message_id AS "messageId",
  revision::text, attempts, edited, edit_pts AS "editPts"`;
// Recheck the database even for a stale dialog list or an in-flight Telegram RPC.
// A fresh membership snapshot can confirm admission ahead of the approval worker.
export const admitted = `chat_id NOT IN (
  SELECT t.chat_id FROM telegram_join_targets t JOIN telegram_accounts a USING(account)
  WHERE a.telegram_user_id=$1 AND t.chat_id IS NOT NULL AND t.status='awaiting_approval'
    AND NOT EXISTS (
      SELECT 1 FROM telegram_membership_snapshots s JOIN telegram_memberships m USING(account)
      WHERE s.account=t.account AND s.telegram_user_id=$1 AND m.chat_id=t.chat_id
        AND s.scan_started_at>=coalesce(t.approval_requested_at,t.created_at)
    )
)`;
export const scope = 'FROM telegram_deferred_replies WHERE telegram_user_id=$1 AND ' + admitted;
export const due = scope + ' AND retry_at <= now()';
export const oldest = 'ORDER BY retry_at, chat_id, message_id';

export function replySelection(userId: string, priority?: ReadonlySet<string>, readable?: ReadonlySet<string>) {
  const values: (string | string[])[] = [userId];
  if (priority?.size) values.push([...priority]);
  const available = readable
    ? scope + ' AND (retry_at <= now() OR (review_pending AND retry_at IS NULL))' +
      ' AND chat_id=ANY($' + values.push([...readable]) + '::bigint[])'
    : due;
  // Bound each scan. Keep chronological service alongside manual and rare classes.
  const candidates = `SELECT chat_id, message_id, revision, attempts, edited, edit_pts, retry_at ${available}`;
  const reserves = [
    ...(priority?.size ? [candidates + ' AND chat_id=ANY($2::bigint[]) ' + oldest + ' LIMIT 4'] : []),
    ...(readable ? [candidates + ' AND review_pending AND retry_at IS NULL ' + oldest + ' LIMIT 1'] : []),
    candidates + " AND last_reason IN ('transient','paused','request_failed') AND retry_at IS NOT NULL " + oldest + ' LIMIT 1',
    candidates + " AND last_reason IN ('access','root_restricted') AND retry_at IS NOT NULL " + oldest + ' LIMIT 1',
    candidates + ` AND attempts>=${replyAttemptLimit} AND retry_at IS NOT NULL ` + oldest + ' LIMIT 1',
  ];
  const selection = `WITH reserved AS ((${reserves.join(') UNION (')})),
    batch AS (SELECT * FROM reserved UNION (${candidates} ${oldest} LIMIT ${replyPageSize}))
    ${fields} FROM batch ORDER BY (chat_id,message_id) IN (SELECT chat_id,message_id FROM reserved) DESC,
    retry_at, chat_id, message_id LIMIT ${replyPageSize}`;
  return { selection, values };
}
