import { joinRetry, joinWorkerSchedule } from '../config/telegram.js';
import { GroupOperationError } from '../telegram/group-errors.js';
import { transaction } from './pool.js';
import { reconcileReadyReimports } from './target-coverage.js';

export const clearance = `coalesce((
  SELECT c.status = 'succeeded' OR c.joins_resumed_at IS NOT NULL
  FROM telegram_cleanup_runs c WHERE c.account = a.account ORDER BY c.id DESC LIMIT 1
), true)`;

export async function reserveJoinAttempt(client, userId, intervalSeconds) {
  // Commit the next eligible time before the request can reach Telegram.
  const result = await client.query(`
    INSERT INTO telegram_join_pacing (telegram_user_id, next_attempt_at)
    VALUES ($1, clock_timestamp() + $2 * interval '1 second')
    ON CONFLICT (telegram_user_id) DO UPDATE SET next_attempt_at = clock_timestamp() + $2 * interval '1 second'
    WHERE telegram_join_pacing.next_attempt_at <= clock_timestamp()`, [userId, intervalSeconds]);
  return result.rowCount === 1;
}

export async function reserveNextTarget(pool, connectedSessions, isReadyForAssignment) {
  if (!connectedSessions().length) return null;
  return transaction(pool, async client => {
    // Serialize load calculations and assignments; release before any Telegram I/O.
    const election = await client.query(`
      SELECT pg_try_advisory_xact_lock(hashtextextended(current_schema() || ':spektr-distribution', 0)) AS won`);
    if (!election.rows[0].won) return null;
    const sessions = connectedSessions();
    if (!sessions.length) return null;
    const names = sessions.map(session => session.accountName);
    const ids = sessions.map(session => session.userId);
    // An import can commit its recheck flag just after a scan published its results.
    const deferred = await client.query('SELECT DISTINCT account FROM telegram_join_targets WHERE recheck_membership');
    if (deferred.rowCount && isReadyForAssignment(sessions)) {
      await reconcileReadyReimports(client, deferred.rows.map(row => row.account));
    }
    await client.query(`
      INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins)
      SELECT name, id, true FROM unnest($1::text[], $2::bigint[]) AS online(name, id)
      ON CONFLICT DO NOTHING`, [names, ids]);
    const eligible = await client.query(`
      SELECT a.account, a.accepts_joins, a.join_capacity_reached, p.next_attempt_at > now() AS join_paced,
        EXISTS (SELECT 1 FROM telegram_account_restrictions r WHERE r.telegram_user_id = a.telegram_user_id) AS restricted
      FROM telegram_accounts a
      JOIN unnest($1::text[], $2::bigint[]) AS online(name, id)
        ON a.account = online.name AND a.telegram_user_id = online.id
      LEFT JOIN telegram_join_pacing p ON p.telegram_user_id = a.telegram_user_id
      WHERE (a.join_blocked_until IS NULL OR a.join_blocked_until <= now()) AND ${clearance}
      ORDER BY (SELECT count(*) FROM telegram_join_targets t WHERE t.account = a.account
        AND t.status IN ('assigned', 'joining', 'awaiting_approval', 'joined')), a.account
      FOR UPDATE OF a`, [names, ids]);
    if (!eligible.rowCount) return null;
    const readers = eligible.rows.filter(row => !row.join_capacity_reached && !row.restricted);
    const writers = readers.filter(row => row.accepts_joins);
    const accounts = writers.filter(row => !row.join_paced).map(row => row.account);
    const canCheckNewTargets = accounts.length > 0 || (writers.length === 0 && readers.length > 0);
    const approvalReaders = eligible.rows.map(row => row.account);
    let due = await client.query(`
      SELECT t.id, t.account, t.status FROM telegram_join_targets t LEFT JOIN telegram_accounts a ON a.account = t.account
      WHERE t.next_join_at <= now() AND ((t.status = 'awaiting_approval' AND t.account = ANY($3::text[]))
        OR ($4 AND t.status IN ('pending', 'assigned', 'joining') AND (
        t.status = 'pending' OR t.account = ANY($1::text[]) OR (
          t.status = 'assigned' AND (NOT a.accepts_joins OR NOT (t.account = ANY($2::text[])))
          AND NOT a.join_capacity_reached AND (a.join_blocked_until IS NULL OR a.join_blocked_until <= now())
        )
      ))) ORDER BY t.next_join_at, t.id LIMIT 1 FOR UPDATE OF t SKIP LOCKED`, [accounts, names, approvalReaders, canCheckNewTargets]);
    if (!due.rowCount) return null;
    if (due.rows[0].status !== 'awaiting_approval' && !isReadyForAssignment(sessions)) {
      // Approval checks perform no join. Continue polling them while new work waits for a snapshot.
      due = await client.query(`
        SELECT id, account, status FROM telegram_join_targets WHERE status = 'awaiting_approval'
          AND next_join_at <= now() AND account = ANY($1::text[])
        ORDER BY next_join_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`, [approvalReaders]);
      if (!due.rowCount) return null;
    }
    const { id, account, status } = due.rows[0];
    // 'assigned' precedes any Telegram call. An expired, unstarted reservation
    // can move if its session went offline or was paused by its operator.
    const checkApproval = status === 'awaiting_approval';
    const accountName = checkApproval || accounts.includes(account) ? account : accounts[0] ?? readers[0].account;
    // Lease the check only. The selected reader may discover that another
    // account already owns the chat, or that membership is still unknown.
    await client.query(`
      UPDATE telegram_join_targets SET next_join_at = now() + $2 * interval '1 second' WHERE id = $1`,
    [id, joinWorkerSchedule.reservationSeconds]);
    return { id, accountName, previousAccount: account, readOnly: checkApproval || !accounts.length };
  });
}

function failureReason(error, retryable) {
  if (error instanceof GroupOperationError && error.failureReason) return error.failureReason;
  if (error.accountAtCapacity) return 'capacity';
  if (error.code === 'RESOURCE_EXHAUSTED' && retryable) return 'telegram_wait';
  if (retryable) return 'temporary';
  if (['NOT_FOUND', 'INVALID_ARGUMENT'].includes(error.code)) return 'invalid_link';
  if (error.code === 'PERMISSION_DENIED') return 'restricted';
  return 'failed';
}

export async function recordJoinError(client, row, error, accountName = row.account, readOnly = false) {
  const retryable = error.retryable ?? ['UNAVAILABLE', 'DEADLINE_EXCEEDED', 'ABORTED', 'CANCELLED'].includes(error.code);
  const reason = failureReason(error, retryable);
  const retryDelay = reason === 'telegram_wait'
    ? (error.retryAfterSeconds || joinRetry.defaultFloodWaitSeconds)
    : Math.min(joinRetry.maxDelaySeconds, joinRetry.initialDelaySeconds * 2 ** Math.min(row.join_failures, 30));
  const checkingApproval = row.status === 'awaiting_approval';
  const delay = checkingApproval ? Math.max(joinRetry.approvalPollSeconds, retryDelay) : retryDelay;
  await client.query('BEGIN');
  try {
    if (reason === 'telegram_wait') {
      await client.query(`
        UPDATE telegram_accounts SET join_blocked_until = greatest(join_blocked_until, now() + $2 * interval '1 second')
        WHERE account = $1`, [accountName, retryDelay]);
    } else if (error.accountAtCapacity) {
      await client.query('UPDATE telegram_accounts SET accepts_joins = false, join_capacity_reached = true WHERE account = $1', [accountName]);
    }
    // A paused reader may check membership but cannot decide a terminal result for the writer.
    if (checkingApproval || retryable || !readOnly) {
      await client.query(`
        UPDATE telegram_join_targets SET join_failures = least(join_failures, 2147483646) + 1, failure_reason = $4,
          next_join_at = now() + $2 * interval '1 second',
          approval_check_failed = false,
          account = CASE WHEN $3 THEN account ELSE $5 END,
          status = CASE WHEN $3 THEN status ELSE 'failed' END
        WHERE id = $1 AND status = $6 AND account IS NOT DISTINCT FROM $7::text`,
      [row.id, delay, checkingApproval || retryable, reason, accountName, row.status, row.account]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
