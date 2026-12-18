import { replyBatchLimit, replyPageSize } from '../../../../config/telegram.js';
import type { Pool } from 'pg';
import { deferredBatch } from '../../../../config/database.js';
import type { PendingReply, Reply, ReplyOutcome, ReplyQueue } from '../../ports/history.ts';
import { WriteBatch } from './write-batch.ts';
import type { WriteLoad } from '../../application/write-load.ts';

type ReplyRow = Omit<PendingReply, 'editPts'> & { editPts: number | null };
type QueuedReply = Reply & { userId: string; key: string };
const fields = `SELECT chat_id::text AS "chatId", message_id AS "messageId",
  revision::text, edited, edit_pts AS "editPts"`;
const due = 'FROM telegram_deferred_replies WHERE telegram_user_id=$1 AND retry_at <= now()';
const oldest = 'ORDER BY retry_at, chat_id, message_id';

export class DeferredReplies implements ReplyQueue {
  readonly #pool: Pool;
  readonly #pending = new Map<string, { row: QueuedReply; saved: Promise<void> }>();
  readonly #batch: WriteBatch<QueuedReply>;
  constructor(pool: Pool, load?: WriteLoad) {
    this.#pool = pool;
    this.#batch = new WriteBatch(deferredBatch, rows => this.#insert(rows), load);
  }

  enqueue(userId: string, item: Reply) {
    const key = userId + ':' + item.chatId + ':' + item.messageId;
    const pending = this.#pending.get(key);
    if (pending) {
      if (item.edited) pending.row.edited = true;
      if (item.editPts != null) pending.row.editPts = Math.max(pending.row.editPts ?? 0, item.editPts);
      return pending.saved;
    }
    const row = { ...item, userId, key };
    const saved = this.#batch.add(row);
    this.#pending.set(key, { row, saved });
    return saved;
  }

  async #insert(rows: QueuedReply[]) {
    // Later edits must receive a new revision even while this query is in flight.
    for (const row of rows) {
      if (this.#pending.get(row.key)?.row === row) this.#pending.delete(row.key);
    }
    await this.#pool.query(`INSERT INTO telegram_deferred_replies AS q (telegram_user_id, chat_id, message_id, edited, edit_pts)
      SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::integer[], $4::boolean[], $5::integer[])
      ON CONFLICT (telegram_user_id,chat_id,message_id)
      DO UPDATE SET revision=DEFAULT, edited=true, attempts=0, retry_at=now(), last_reason='queued',
        edit_pts=greatest(q.edit_pts, excluded.edit_pts)
      -- A restart after COMMIT can replay the same marker. Preserve its retry
      -- deadline and revision unless a different edit may have arrived.
      WHERE excluded.edited AND (NOT q.edited OR q.edit_pts IS NULL OR excluded.edit_pts IS NULL
        OR excluded.edit_pts > q.edit_pts)`,
    [rows.map(r => r.userId), rows.map(r => r.chatId), rows.map(r => r.messageId),
      rows.map(r => r.edited ?? false), rows.map(r => r.editPts)]);
  }

  async due(userId: string, priority?: ReadonlySet<string>, members?: ReadonlySet<string>) {
    // Limit both index scans before merging. At least eight places remain
    // available in chronological order even under constant manual refresh.
    const candidates = `SELECT chat_id, message_id, revision, edited, edit_pts, retry_at ${due}`;
    const selection = priority?.size ? `WITH requested AS (
      ${candidates} AND chat_id=ANY($2::bigint[]) ${oldest} LIMIT 4
    ), batch AS (SELECT * FROM requested UNION (${candidates} ${oldest} LIMIT ${replyPageSize}))
    ${fields} FROM batch ORDER BY (chat_id,message_id) IN (SELECT chat_id,message_id FROM requested) DESC,
      retry_at, chat_id, message_id LIMIT ${replyPageSize}` : `${fields} ${due} ${oldest} LIMIT ${replyPageSize}`;
    const { rows } = await this.#pool.query<ReplyRow>(selection, priority?.size ? [userId, [...priority]] : [userId]);
    // Keep the fair first page. Only expand existing member batches, never visitor
    // previews (one RPC per reply) or explicitly paced manual recovery slots.
    if (rows.length === replyPageSize && members?.size) {
      const chats = [...new Set(rows.map(row => row.chatId).filter(id => members.has(id)))];
      if (chats.length) {
        const extra = await this.#pool.query<ReplyRow>(`${fields} ${due}
          AND chat_id=ANY($2::bigint[]) AND attempts<8
          AND (chat_id,message_id) NOT IN (SELECT * FROM unnest($3::bigint[],$4::integer[]))
          ${oldest} LIMIT $5`, [userId, chats, rows.map(r => r.chatId), rows.map(r => r.messageId),
          replyBatchLimit - replyPageSize]);
        rows.push(...extra.rows);
      }
    }
    return rows.map(({ edited, editPts, ...row }) => ({
      ...row, ...(edited && { edited }), ...(editPts != null && { editPts }),
    }));
  }

  async settle(userId: string, item: PendingReply, resolved: ReplyOutcome) {
    const where = ' WHERE telegram_user_id=$1 AND chat_id=$2 AND message_id=$3 AND revision=$4';
    const key = [userId, item.chatId, item.messageId, item.revision];
    if (resolved === true) {
      await this.#pool.query('DELETE FROM telegram_deferred_replies' + where, key);
      return;
    }
    const reason = resolved === null ? 'paused' : resolved === false ? 'unresolved' : resolved;
    // A manual recovery gets one more check, not a fresh series of eight retries.
    const update = reason === 'paused' || reason === 'transient'
      ? "retry_at=now()+CASE WHEN $5='paused' THEN interval '15 minutes' ELSE interval '1 minute' END"
      : `attempts=least(attempts+1,8),
         retry_at=CASE WHEN attempts < 7 THEN now() + interval '5 minutes' * power(2, attempts) END`;
    await this.#pool.query('UPDATE telegram_deferred_replies SET last_reason=$5, ' + update + where, [...key, reason]);
  }
}
