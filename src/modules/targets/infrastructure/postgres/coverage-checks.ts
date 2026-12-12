import type { SqlConnection } from '../../../../db/session-locks.ts';
import { isOperationError, type Session, type TargetRow } from '../../domain/target.ts';
import { targetStatus } from '../../../../contracts/targets.js';
import { telegramConfig } from '../../../../config/telegram.js';

// Telegram can hide the chat ID of a private invitation until the application is approved.
export async function deferAmbiguousJoin(client: SqlConnection, row: TargetRow, chatId: string,
  accountName: string, sessions: Session[]) {
  const { rows } = await client.query<{ account: string }>(`SELECT DISTINCT account FROM telegram_join_targets
    WHERE id<>$1 AND account IS NOT NULL AND status IN ('joining','awaiting_approval')
      AND (chat_id IS NULL OR $2::bigint IS NULL)
      AND (target_kind='invite_hash' OR $3='invite_hash')`, [row.id, chatId || null, row.target_kind]);
  if (!rows.some(r => r.account !== accountName)) return null;
  const applicant = rows.length === 1 && sessions.find(s => s.accountName === rows[0]?.account);
  if (applicant && row.status === targetStatus.pending) {
    // A new, unsubmitted reference can use the original applicant. The worker will inspect it again.
    const updated = await client.query<TargetRow>(`UPDATE telegram_join_targets t SET account=a.account,status='assigned',
      next_join_at=now(), assigned_from_queue_at=clock_timestamp()
      FROM telegram_accounts a WHERE t.id=$1 AND t.status='pending' AND t.account IS NULL
      AND a.account=$2 AND a.telegram_user_id=$3 AND a.accepts_joins AND NOT a.join_capacity_reached
      AND (a.join_blocked_until IS NULL OR a.join_blocked_until<=now()) RETURNING t.*`,
    [row.id, applicant.accountName, applicant.userId]);
    if (updated.rows[0]) return updated.rows[0];
  }
  return row;
}

export async function offlineCoverageUnknown(client: SqlConnection, offlineNames: string[], chatId: string) {
  if (!offlineNames.length) return false;
  const { rows } = await client.query<{ unknown: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM unnest($1::text[]) saved(account)
      LEFT JOIN telegram_membership_snapshots s ON s.account = saved.account
      WHERE s.account IS NULL OR EXISTS (
        SELECT 1 FROM telegram_accounts a
        WHERE (a.account = saved.account AND a.telegram_user_id <> s.telegram_user_id)
           OR (a.telegram_user_id = s.telegram_user_id AND a.account <> saved.account)
      ) OR ($2::boolean AND EXISTS (
        SELECT 1 FROM telegram_memberships m WHERE m.account = saved.account
      )) OR ($2::boolean AND EXISTS (
        SELECT 1 FROM telegram_join_targets t WHERE t.account = saved.account
          AND t.status IN ('joined', 'already_member')
          AND (s.scan_started_at IS NULL OR s.scan_started_at <= coalesce(t.membership_observed_at, t.created_at))
      ))
    ) AS unknown`, [offlineNames, !chatId]);
  return rows[0]?.unknown ?? true;
}

export async function mayInspect(client: SqlConnection, { accountName, userId }: Session) {
  const { rows } = await client.query<{ allowed: boolean }>(`
    SELECT NOT EXISTS (
      SELECT 1 FROM telegram_accounts
      WHERE (account = $1 OR telegram_user_id = $2) AND (
        account <> $1 OR telegram_user_id <> $2 OR join_blocked_until > now() OR join_capacity_reached
      )
    ) AS allowed`, [accountName, userId]);
  return rows[0]?.allowed ?? false;
}

export async function noteInspectionLimit(client: SqlConnection, { accountName, userId }: Session, error: unknown) {
  if (!isOperationError(error)) throw error;
  const atCapacity = error.accountAtCapacity === true;
  const seconds = Number.isSafeInteger(error.retryAfterSeconds) && (error.retryAfterSeconds ?? 0) > 0
    ? error.retryAfterSeconds : atCapacity ? null : telegramConfig.defaultFloodWaitSeconds;
  // The row may not exist for a newly connected session. Set the initial
  // block on insertion, then merge with a concurrent registration by user ID.
  const inserted = await client.query(`
    INSERT INTO telegram_accounts
      (account, telegram_user_id, accepts_joins, join_capacity_reached, join_blocked_until)
    VALUES ($1, $2, NOT $3::boolean, $3, now() + $4 * interval '1 second')
    ON CONFLICT DO NOTHING`, [accountName, userId, atCapacity, seconds]);
  if (!inserted.rowCount) {
    await client.query(`
      UPDATE telegram_accounts SET
        accepts_joins = accepts_joins AND NOT $2::boolean,
        join_capacity_reached = join_capacity_reached OR $2,
        join_blocked_until = greatest(join_blocked_until, now() + $3 * interval '1 second')
      WHERE telegram_user_id = $1`, [userId, atCapacity, seconds]);
  }
}
