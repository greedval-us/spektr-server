import { mergePendingEdit } from '../../domain/reply-revisions.ts';
import { replyBatchLimit, replyPageSize } from '../../../../config/telegram.js';
import type { Pool } from 'pg';
import { fields, due, scope, oldest, admitted, replySelection, type ReplyRow } from './reply-selection.ts';
import { replyAttemptLimit } from '../../domain/reply-disposition.ts';
import { reviewOne } from './reply-review.ts';
import { archiveMissing, currentDiagnosis, diagnoseReplies, releaseDiagnosis } from './reply-diagnostics.ts';
import { deferredBatch } from '../../../../config/database.js';
import type { PendingReply, Reply, ReplyOutcome, ReplyCheck, ReplyQueue } from '../../ports/history.ts';
import { WriteBatch } from './write-batch.ts';
import type { WriteLoad } from '../../application/write-load.ts';

// Only conclusive failures spend an attempt. Give a different history window
// a turn before the current window retries a timeout.
function retryUpdate(reason: string, result?: string) {
  if (reason === 'root_restricted') return 'retry_at=NULL';
  if (reason === 'paused') return "retry_at=now()+interval '15 minutes'";
  if (reason === 'transient') return result === 'history_deferred'
    ? "retry_at=now()+interval '45 seconds'" : "retry_at=now()+interval '1 minute'";
  return `attempts=least(attempts+1,${replyAttemptLimit}),
    retry_at=CASE WHEN attempts < ${replyAttemptLimit - 1} THEN now() + interval '5 minutes' * power(2, attempts) END`;
}

type QueuedReply = Reply & { userId: string; key: string };

function currentMarker(item: PendingReply) {
  return ' WHERE telegram_user_id=$1 AND chat_id=$2 AND message_id=$3 AND revision=$4 AND ' + admitted +
    (item.diagnostic ? ' AND ' + currentDiagnosis : '');
}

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
      mergePendingEdit(pending.row, item);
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

  async nextDelay(userId: string, readable: ReadonlySet<string>) {
    if (!readable.size) return;
    const result = await this.#pool.query<{ ms: number }>(`SELECT
      greatest(0,extract(epoch FROM scheduled_at-now())*1000)::float8 AS ms ${scope}
      AND retry_at IS NOT NULL AND chat_id=ANY($2::bigint[]) ${oldest} LIMIT 1`, [userId,[...readable]]);
    return result.rows[0]?.ms;
  }

  async due(userId: string, priority?: ReadonlySet<string>, members?: ReadonlySet<string>, readable?: ReadonlySet<string>) {
    // Missing dialogs retain their revision and attempts until visibility returns.
    // Filter before LIMIT so inaccessible chats cannot consume the entire batch.
    if (readable?.size === 0) return [];
    const { selection, values } = replySelection(userId, priority, readable);
    const { rows } = await this.#pool.query<ReplyRow>(selection, values);
    // Keep the fair first page. Only expand existing member batches. Previews
    // stay bounded by the first page and recovery keeps its scheduled slots.
    if (rows.length === replyPageSize && members?.size) {
      const chats = [...new Set(rows.map(row => row.chatId).filter(id => members.has(id) && (!readable || readable.has(id))))];
      if (chats.length) {
        const extra = await this.#pool.query<ReplyRow>(`${fields} ${due}
          AND chat_id=ANY($2::bigint[]) AND attempts<${replyAttemptLimit}
          AND (chat_id,message_id) NOT IN (SELECT * FROM unnest($3::bigint[],$4::integer[]))
          ${oldest} LIMIT $5`, [userId, chats, rows.map(r => r.chatId), rows.map(r => r.messageId),
          replyBatchLimit - replyPageSize]);
        rows.push(...extra.rows);
      }
    }
    if (members?.size && readable) {
      const eligible = [...members].filter(id => readable.has(id));
      if (eligible.length) {
        const safety = await reviewOne(this.#pool,userId,eligible);
        if (safety.length && rows.length >= replyBatchLimit) rows.pop();
        rows.push(...safety);
        // Give fresh work, manual recovery and the normal safety check priority.
        if (rows.length < replyBatchLimit && !rows.some(row => row.attempts >= replyAttemptLimit)) {
          rows.push(...await diagnoseReplies(this.#pool, userId, eligible, replyBatchLimit - rows.length));
        }
      }
    }
    return rows.map(({ edited, editPts, rootId, ...row }) => ({
      ...row, ...(edited && { edited }), ...(editPts != null && { editPts }), ...(rootId != null && { rootId }),
    }));
  }

  // An account-wide limit is diagnostic only. Preserve the item's current slot and attempt count.
  async recordLimit(userId: string, item: PendingReply, check: ReplyCheck) {
    await this.#record(userId, item, check);
  }

  async #record(userId: string, item: PendingReply, check?: ReplyCheck, outcome?: string) {
    if (item.diagnostic && (!outcome || outcome === 'paused' || outcome === 'transient')) {
      await this.#pool.query(releaseDiagnosis, [userId, item.chatId, item.messageId, item.revision]);
      return;
    }
    const update = `UPDATE telegram_deferred_replies SET
      parent_message_id=coalesce($5,parent_message_id), root_message_id=coalesce($6,root_message_id),
      check_stage=$7, check_result=$8, telegram_error=$9, checked_at=clock_timestamp()
      ${outcome ? ', last_reason=$10, review_pending=false' : ''}
      ${outcome && !item.diagnostic ? ', ' + retryUpdate(outcome, check?.result) : ''}
      ${currentMarker(item)}`;
    const sql = outcome && item.diagnostic ? `WITH recorded AS (${update} RETURNING revision)
      DELETE FROM telegram_reply_diagnostics WHERE telegram_user_id=$1 AND chat_id=$2
        AND message_id=$3 AND revision IN (SELECT revision FROM recorded)` : update;
    await this.#pool.query(sql, [userId, item.chatId, item.messageId, item.revision,
      check?.parentId, check?.rootId, check?.stage, check?.result, check?.rpc, ...(outcome ? [outcome] : [])]);
  }

  async settle(userId: string, item: PendingReply, resolved: ReplyOutcome, check?: ReplyCheck) {
    // A verified send date cannot move into the window on retry. Complete
    // the marker like a delivered reply, preserving any newer edit revision.
    if (resolved === true || resolved === 'before_join') {
      await this.#pool.query('DELETE FROM telegram_deferred_replies' + currentMarker(item),
        [userId, item.chatId, item.messageId, item.revision]);
      return;
    }
    if (item.diagnostic && resolved === 'missing' && check?.stage === 'message' &&
        check.result === 'message_missing' && !check.rpc) {
      const saved = await this.#pool.query(archiveMissing, [userId, item.chatId, item.messageId, item.revision]);
      if (saved.rowCount) return;
    }
    const reason = resolved === null ? 'paused' : resolved === false ? 'root_unverified' : resolved;
    await this.#record(userId, item, check, reason);
  }
}
