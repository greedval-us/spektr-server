import type { SqlConnection } from '../../../../db/session-locks.ts';
import { lockMembershipPublication } from '../../../../db/membership-lock.ts';
import type { CleanupDialog } from '../../ports/cleanup.ts';
import { cleanupReasons } from '../../../../contracts/transport.js';
import { failure } from '../../../../errors.js';

export type CleanupPeer = Pick<CleanupDialog, 'peerId' | 'kind'>;
export type CleanupPlan = {
  accountName: string; userId: string; confirmationId: string; dialogs: readonly CleanupPeer[];
};
export type CleanupResult = {
  live: readonly CleanupPeer[] | null; reason?: string; retryAfterSeconds?: number; incomplete?: boolean;
};

export const interrupted = cleanupReasons.interrupted;

export async function startRun(query: SqlConnection['query'], { accountName, userId, confirmationId, dialogs }: CleanupPlan) {
  const identity = await query(`
    INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins) VALUES ($1, $2, false)
    ON CONFLICT (account) DO UPDATE SET accepts_joins = false
      WHERE telegram_accounts.telegram_user_id = EXCLUDED.telegram_user_id
    RETURNING account`, [accountName, userId]);
  if (!identity.rowCount) throw failure('FAILED_PRECONDITION');
  // An abandoned job from a disconnected DB session cannot own this lock any more.
  await query(`UPDATE telegram_cleanup_runs SET status = 'partial', finished_at = now(), reason = $2
    WHERE account = $1 AND status IN ('queued','running')`, [accountName, interrupted]);
  const run = await query<{ id: string }>(`INSERT INTO telegram_cleanup_runs (account,confirmation_id,status)
    VALUES ($1,$2,'running') RETURNING id`, [accountName, confirmationId]);
  const id = run.rows[0]?.id;
  if (!id) throw failure('UNAVAILABLE');
  await query(`INSERT INTO telegram_cleanup_dialogs (cleanup_id,peer_id,kind)
    SELECT $1, * FROM unnest($2::bigint[], $3::text[])`, [id, dialogs.map(d => d.peerId), dialogs.map(d => d.kind)]);
  await query(`UPDATE telegram_join_targets SET status = 'pending', account = NULL, next_join_at = now()
    WHERE account = $1 AND status = 'assigned'`, [accountName]);
  return id;
}

export async function finishRun(query: SqlConnection['query'], accountName: string, id: string,
  { live, reason, retryAfterSeconds = 0, incomplete }: CleanupResult) {
  // Serialize archive creation with snapshot publication and restoration.
  await lockMembershipPublication({ query }, accountName);
  if (live) {
    const groups = live.filter(d => d.kind !== 'private').map(d => d.peerId);
    await query(`UPDATE telegram_join_targets t SET status = 'left', recheck_membership = false
      WHERE account = $1 AND chat_id IS NOT NULL AND NOT (chat_id = ANY($2::bigint[]))
        AND (status IN ('joined','already_member') OR (status IN ('joining','awaiting_approval')
          AND EXISTS (SELECT 1 FROM telegram_cleanup_dialogs d WHERE d.cleanup_id = $3
            AND d.peer_id = t.chat_id AND d.status = 'left')))`, [accountName, groups, id]);
  }
  const pending = await query<{ n: number }>(`SELECT count(*)::int AS n FROM telegram_join_targets
    WHERE account = $1 AND status IN ('joining','awaiting_approval')`, [accountName]);
  const unresolved = pending.rows[0]?.n;
  if (unresolved === undefined) throw failure('UNAVAILABLE');
  const succeeded = live?.length === 0 && !unresolved && !incomplete;
  await query(`UPDATE telegram_cleanup_runs SET finished_at = now(),
    status = $2, verified = $3, remaining_dialogs = $4, unresolved_requests = $5, reason = $6,
    retry_at = CASE WHEN $7::int > 0 THEN now() + $7 * interval '1 second' END WHERE id = $1`,
  [id, succeeded ? 'succeeded' : 'partial', Boolean(live), live?.length ?? 0, unresolved,
    reason || (unresolved ? cleanupReasons.unresolved : ''), retryAfterSeconds || 0]);
  if (succeeded) {
    await query(`WITH departed AS (
      INSERT INTO telegram_reply_archives (telegram_user_id, chat_id, archived_at)
      SELECT a.telegram_user_id, d.peer_id, clock_timestamp()
      FROM telegram_cleanup_dialogs d JOIN telegram_accounts a ON a.account=$2
      WHERE d.cleanup_id=$1 AND d.status='left' AND d.kind<>'private'
        AND EXISTS (SELECT FROM telegram_deferred_replies q
          WHERE q.telegram_user_id=a.telegram_user_id AND q.chat_id=d.peer_id)
      ON CONFLICT (telegram_user_id, chat_id) DO UPDATE SET archived_at=excluded.archived_at
      RETURNING telegram_user_id,chat_id,archived_at
    )
    INSERT INTO telegram_unavailable_groups(telegram_user_id,chat_id,account,status,reason,archived_at)
    SELECT telegram_user_id,chat_id,$2,'archived','departed',archived_at FROM departed
    ON CONFLICT (telegram_user_id,chat_id) DO UPDATE SET account=excluded.account,
      status='archived',reason='departed',archived_at=excluded.archived_at,revision=DEFAULT,
      last_checked_at=excluded.archived_at,missing_since=NULL,recovered_at=NULL,replacement_account=NULL`, [id, accountName]);
  }
  if (retryAfterSeconds > 0) {
    await query(`UPDATE telegram_accounts a SET join_blocked_until = greatest(a.join_blocked_until, c.retry_at)
      FROM telegram_cleanup_runs c WHERE c.id = $1 AND a.account = c.account`, [id]);
  }
}
