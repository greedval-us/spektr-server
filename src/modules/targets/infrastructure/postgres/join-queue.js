// @ts-check
/** @import { Session, JoinWork } from '../../domain/target.ts' */
import { targetStatus } from '../../../../contracts/targets.js';
import { clearance } from '../../../../db/join-clearance.js';
import { lockSql } from '../../../../db/lock-keys.js';
import { joinWorkerSchedule } from '../../../../config/telegram.js';
import { transaction } from '../../../../db/pool.js';
import { reconcileReadyReimports } from './target-coverage.ts';

export { clearance };

/** @param {import('../../../../db/session-locks.ts').SqlConnection} client @param {string} userId @param {number} intervalSeconds */
export async function reserveJoinAttempt(client, userId, intervalSeconds) {
  // Commit the next eligible time before the request can reach Telegram.
  const result = await client.query(`
    INSERT INTO telegram_join_pacing (telegram_user_id, next_attempt_at)
    VALUES ($1, clock_timestamp() + $2 * interval '1 second')
    ON CONFLICT (telegram_user_id) DO UPDATE SET next_attempt_at = clock_timestamp() + $2 * interval '1 second'
    WHERE telegram_join_pacing.next_attempt_at <= clock_timestamp()`, [userId, intervalSeconds]);
  return result.rowCount === 1;
}

/**
 * @param {import('pg').Pool} pool
 * @param {() => Session[]} connectedSessions
 * @param {(sessions: Session[]) => boolean} isReadyForAssignment
 * @returns {Promise<JoinWork | null>}
 */
export async function reserveNextTarget(pool, connectedSessions, isReadyForAssignment) {
  if (!connectedSessions().length) return null;
  return transaction(pool, async client => {
    // Serialize load calculations and assignments; release before any Telegram I/O.
    const election = await client.query(`
      SELECT pg_try_advisory_xact_lock(${lockSql.distribution}) AS won`);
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
    if (due.rows[0].status !== targetStatus.awaitingApproval && !isReadyForAssignment(sessions)) {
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
    const checkApproval = status === targetStatus.awaitingApproval;
    const accountName = checkApproval || accounts.includes(account) ? account : accounts[0] ?? readers[0]?.account;
    if (!accountName) return null;
    // Lease the check only. The selected reader may discover that another
    // account already owns the chat, or that membership is still unknown.
    await client.query(`
      UPDATE telegram_join_targets SET next_join_at = now() + $2 * interval '1 second' WHERE id = $1`,
    [id, joinWorkerSchedule.reservationSeconds]);
    return { id, accountName, previousAccount: account, readOnly: checkApproval || !accounts.length };
  });
}
