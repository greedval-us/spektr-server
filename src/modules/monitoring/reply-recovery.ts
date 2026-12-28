import { replyAccess } from '../../db/reply-access.ts';
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { transaction } from '../../db/pool.js';
import { replyPageSize } from '../../config/telegram.js';

type Candidate = {
  account: string; telegram_user_id: string; chat_id: string; message_id: number;
  revision: string; last_reason: string; blocked: boolean;
};

// Only current members with collection enabled. A previous pass must finish
// before another can start, even when two operators use different chat lists.
const candidates = `WITH ${replyAccess('accounts')}, busy AS (
    SELECT DISTINCT r.telegram_user_id FROM telegram_reply_schedule r
    JOIN reply_access access USING(telegram_user_id, chat_id)
    WHERE r.archive_state IS NULL AND r.attempts>=8 AND (r.retry_at IS NOT NULL OR r.review_pending) AND access.access='active'
  )
  SELECT a.account,q.telegram_user_id,q.chat_id,q.message_id,q.revision,q.last_reason,
    (NOT access.member OR access.access<>'active' OR busy.telegram_user_id IS NOT NULL
      OR q.archive_state IS NOT NULL OR q.review_after IS NOT NULL) AS blocked
  FROM telegram_reply_schedule q
  JOIN telegram_accounts a USING(telegram_user_id)
  JOIN reply_access access USING(telegram_user_id, chat_id)
  LEFT JOIN busy USING(telegram_user_id)
  WHERE a.account=ANY($1::text[]) AND q.attempts>=8 AND q.retry_at IS NULL AND NOT q.review_pending
  ORDER BY a.account,q.message_id,q.chat_id LIMIT 10001`;

export function recoverReplies(pool: Pool, accounts: string[], expected?: string) {
  if (!accounts.length || accounts.some(name => !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name))) {
    throw new Error('Укажите имена аккаунтов.');
  }
  return transaction(pool, async db => {
    await db.query(expected === undefined ? 'SET TRANSACTION READ ONLY' : 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
    await db.query("SET LOCAL lock_timeout='3s'");
    const { rows } = await db.query<Candidate>(candidates, [accounts]);
    if (rows.length > 10000) throw new Error('Сократите список аккаунтов.');
    const digest = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    const countsByAccount = new Map<string, { eligible: number; blocked: number }>();
    for (const row of rows) {
      const counts = countsByAccount.get(row.account) ?? { eligible: 0, blocked: 0 };
      counts[row.blocked ? 'blocked' : 'eligible']++;
      countsByAccount.set(row.account, counts);
    }
    const summary = Object.fromEntries(countsByAccount);
    const ready = rows.filter(row => !row.blocked);
    if (expected === undefined) return { digest, summary, scheduled: 0 };
    if (digest !== expected || !ready.length) throw new Error('План изменился или нет доступных записей.');
    // Revision guards against edits and stale workers. Pace all chats of an
    // account together, without resetting attempts or touching active retries.
    const result = await db.query(`WITH batch AS (
      SELECT *, (row_number() OVER (PARTITION BY uid ORDER BY mid,chat)-1)/$2::bigint AS slot
      FROM jsonb_to_recordset($1::jsonb) AS t(uid bigint,chat bigint,mid int,rev bigint)
    )
    UPDATE telegram_deferred_replies q SET revision=DEFAULT,safety_reviewed=true,retry_at=now()+batch.slot*interval '1 minute'
    FROM batch WHERE q.telegram_user_id=batch.uid AND q.chat_id=batch.chat AND q.message_id=batch.mid
      AND q.revision=batch.rev AND q.retry_at IS NULL AND q.attempts>=8`,
    [JSON.stringify(ready.map(r => ({ uid: r.telegram_user_id, chat: r.chat_id, mid: r.message_id, rev: r.revision }))), replyPageSize]);
    if (result.rowCount !== ready.length) throw new Error('Очередь изменилась. Повторите просмотр.');
    return { summary, scheduled: result.rowCount };
  });
}
