import { replyBatchLimit, replyPageSize } from '../../../../config/telegram.js';
import type { Pool } from 'pg';
import { reviewOne } from './reply-review.ts';
import { deferredBatch } from '../../../../config/database.js';
import type { PendingReply, Reply, ReplyOutcome, ReplyCheck, ReplyQueue } from '../../ports/history.ts';
import { WriteBatch } from './write-batch.ts';
import type { WriteLoad } from '../../application/write-load.ts';

type ReplyRow = Omit<PendingReply, 'editPts'> & { editPts: number | null };
type QueuedReply = Reply & { userId: string; key: string };
const fields = `SELECT chat_id::text AS "chatId", message_id AS "messageId",
  revision::text, edited, edit_pts AS "editPts"`;
// Recheck the database even for a stale dialog list or an in-flight Telegram RPC.
// A fresh membership snapshot can confirm admission ahead of the approval worker.
const admitted = `chat_id NOT IN (
  SELECT t.chat_id FROM telegram_join_targets t JOIN telegram_accounts a USING(account)
  WHERE a.telegram_user_id=$1 AND t.chat_id IS NOT NULL AND t.status='awaiting_approval'
    AND NOT EXISTS (
      SELECT 1 FROM telegram_membership_snapshots s JOIN telegram_memberships m USING(account)
      WHERE s.account=t.account AND s.telegram_user_id=$1 AND m.chat_id=t.chat_id
        AND s.scan_started_at>=coalesce(t.approval_requested_at,t.created_at)
    )
)`;
const scope = 'FROM telegram_deferred_replies WHERE telegram_user_id=$1 AND ' + admitted;
const due = scope + ' AND retry_at <= now()';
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
    await this.#pool.query(`INSERT INTO telegram_deferred_replies AS q (telegram_user_id, chat_id, message_id, edited, edit_pts, parent_message_id, root_message_id)
      SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::integer[], $4::boolean[], $5::integer[], $6::integer[], $7::integer[])
      ON CONFLICT (telegram_user_id,chat_id,message_id)
      DO UPDATE SET revision=DEFAULT, edited=true, attempts=0, safety_reviewed=false, retry_at=now(), last_reason='queued', review_pending=false,
        parent_message_id=excluded.parent_message_id, root_message_id=excluded.root_message_id,
        check_stage=NULL, check_result=NULL, telegram_error=NULL, checked_at=NULL,
        edit_pts=greatest(q.edit_pts, excluded.edit_pts)
      -- A restart after COMMIT can replay the same marker. Preserve its retry
      -- deadline and revision unless a different edit may have arrived.
      WHERE excluded.edited AND (NOT q.edited OR q.edit_pts IS NULL OR excluded.edit_pts IS NULL
        OR excluded.edit_pts > q.edit_pts)`,
    [rows.map(r => r.userId), rows.map(r => r.chatId), rows.map(r => r.messageId),
      rows.map(r => r.edited ?? false), rows.map(r => r.editPts), rows.map(r => r.parentId), rows.map(r => r.rootId)]);
  }

  async due(userId: string, priority?: ReadonlySet<string>, members?: ReadonlySet<string>, readable?: ReadonlySet<string>) {
    // Missing dialogs retain their revision and attempts until visibility returns.
    // Filter before LIMIT so inaccessible chats cannot consume the entire batch.
    if (readable?.size === 0) return [];
    const values: (string | string[])[] = [userId];
    if (priority?.size) values.push([...priority]);
    // A review never displaces a scheduled retry in chronological order (NULLS LAST).
    const available = readable
      ? scope + ' AND (retry_at <= now() OR (review_pending AND retry_at IS NULL))' +
        ' AND chat_id=ANY($' + values.push([...readable]) + '::bigint[])'
      : due;
    // Limit both index scans before merging. At least eight places remain
    // available in chronological order even under constant manual refresh.
    const candidates = `SELECT chat_id, message_id, revision, edited, edit_pts, retry_at ${available}`;
    const selection = priority?.size ? `WITH requested AS (
      ${candidates} AND chat_id=ANY($2::bigint[]) ${oldest} LIMIT 4
    ), batch AS (SELECT * FROM requested UNION (${candidates} ${oldest} LIMIT ${replyPageSize}))
    ${fields} FROM batch ORDER BY (chat_id,message_id) IN (SELECT chat_id,message_id FROM requested) DESC,
      retry_at, chat_id, message_id LIMIT ${replyPageSize}` : `${fields} ${available} ${oldest} LIMIT ${replyPageSize}`;
    const { rows } = await this.#pool.query<ReplyRow>(selection, values);
    // Keep the fair first page. Only expand existing member batches. Previews
    // stay bounded by the first page and recovery keeps its scheduled slots.
    if (rows.length === replyPageSize && members?.size) {
      const chats = [...new Set(rows.map(row => row.chatId).filter(id => members.has(id) && (!readable || readable.has(id))))];
      if (chats.length) {
        const extra = await this.#pool.query<ReplyRow>(`${fields} ${due}
          AND chat_id=ANY($2::bigint[]) AND attempts<8
          AND (chat_id,message_id) NOT IN (SELECT * FROM unnest($3::bigint[],$4::integer[]))
          ${oldest} LIMIT $5`, [userId, chats, rows.map(r => r.chatId), rows.map(r => r.messageId),
          replyBatchLimit - replyPageSize]);
        rows.push(...extra.rows);
      }
    }
    if (!rows.length && members?.size && readable) {
      const eligible = [...members].filter(id => readable.has(id));
      if (eligible.length) rows.push(...await reviewOne(this.#pool,userId,eligible));
    }
    return rows.map(({ edited, editPts, ...row }) => ({
      ...row, ...(edited && { edited }), ...(editPts != null && { editPts }),
    }));
  }

  // An account-wide limit is diagnostic only. Preserve the item's current slot and attempt count.
  async recordLimit(userId: string, item: PendingReply, check: ReplyCheck) {
    await this.#record([userId, item.chatId, item.messageId, item.revision], check);
  }

  async #record(key: (number | string)[], check?: ReplyCheck, retry?: { reason: string; update: string }) {
    await this.#pool.query(`UPDATE telegram_deferred_replies SET
      parent_message_id=coalesce($5,parent_message_id), root_message_id=coalesce($6,root_message_id),
      check_stage=$7, check_result=$8, telegram_error=$9, checked_at=clock_timestamp()
      ${retry ? ', last_reason=$10, review_pending=false, ' + retry.update : ''}
      WHERE telegram_user_id=$1 AND chat_id=$2 AND message_id=$3 AND revision=$4 AND ${admitted}`,
    [...key, check?.parentId, check?.rootId, check?.stage, check?.result, check?.rpc, ...(retry ? [retry.reason] : [])]);
  }

  async settle(userId: string, item: PendingReply, resolved: ReplyOutcome, check?: ReplyCheck) {
    const where = ' WHERE telegram_user_id=$1 AND chat_id=$2 AND message_id=$3 AND revision=$4 AND ' + admitted;
    const key = [userId, item.chatId, item.messageId, item.revision];
    // A verified send date cannot move into the window on retry. Complete
    // the marker like a delivered reply, preserving any newer edit revision.
    if (resolved === true || resolved === 'before_join') {
      await this.#pool.query('DELETE FROM telegram_deferred_replies' + where, key);
      return;
    }
    const reason = resolved === null ? 'paused' : resolved === false ? 'root_unverified' : resolved;
    // A manual recovery gets one more check, not a fresh series of eight retries.
    const update = reason === 'paused' || reason === 'transient'
      ? "retry_at=now()+CASE WHEN $10='paused' THEN interval '15 minutes' ELSE interval '1 minute' END"
      : `attempts=least(attempts+1,8),
         retry_at=CASE WHEN attempts < 7 THEN now() + interval '5 minutes' * power(2, attempts) END`;
    await this.#record(key, check, { reason, update });
  }
}
