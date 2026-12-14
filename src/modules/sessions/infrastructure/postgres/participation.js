import { lockSql } from '../../../../db/lock-keys.js';
import { errorCode, failure } from '../../../../errors.js';
import { positiveId } from '../../../../request-validation.js';
import { transaction } from '../../../../db/pool.js';
import { clearance } from '../../../../db/join-clearance.js';

/** @typedef {{
 *   account: string, telegram_user_id: string | null, accepts_joins: boolean,
 *   restricted: boolean, joined_count: string | null, synced_at: Date | null
 * }} SessionRow */
/** @typedef {{acquired: boolean, cleaning: boolean, restricted: boolean}} ParticipationCheck */

/** @param {'session_offline' | 'session_busy' | 'cleanup_running' | 'telegram_restricted' | 'identity_conflict'} participationReason */
function unavailableAccount(participationReason) {
  return Object.assign(new Error('Account unavailable for assignment.'), { code: 'FAILED_PRECONDITION', participationReason });
}

/** @param {import('pg').Pool | import('pg').PoolClient} pool @param {string[]} names
 * @param {readonly import('../../domain/session.ts').SessionIdentity[]} onlineSessions
 * @param {boolean} [includeHealth] */
export async function listSessionInfo(pool, names, onlineSessions, includeHealth = false) {
  if (names.length === 0) return [];
  const online = new Map(onlineSessions.map(session => [session.accountName, session.userId]));
  // Count by the (account, chat_id) key only for a matching snapshot.
  // A missing snapshot stays distinct from a completed scan with zero chats.
  /** @type {import('pg').QueryResult<SessionRow>} */
  const { rows } = await pool.query(`
    SELECT requested.account, a.telegram_user_id, coalesce(a.accepts_joins, false) AND ${clearance} AS accepts_joins,
      EXISTS (SELECT 1 FROM telegram_account_restrictions r
        WHERE r.telegram_user_id = coalesce(requested.online_id, a.telegram_user_id)) AS restricted,
      CASE WHEN snapshot.account IS NOT NULL THEN
        (SELECT count(*) FROM telegram_memberships m WHERE m.account = snapshot.account)
      END AS joined_count, snapshot.synced_at
    FROM unnest($1::text[], $2::bigint[]) AS requested(account, online_id)
    LEFT JOIN telegram_accounts a ON a.account = requested.account
    LEFT JOIN telegram_membership_snapshots snapshot ON snapshot.account = requested.account
      AND (requested.online_id IS NULL OR requested.online_id = snapshot.telegram_user_id)
    ORDER BY requested.account COLLATE "C"`, [names, names.map(name => online.get(name) ?? null)]);
  return rows.map(row => {
    const accountName = row.account;
    const userId = online.get(accountName) ?? '';
    const connected = Boolean(userId);
    const acceptsJoins = !row.restricted && (row.telegram_user_id === null
      ? connected : row.accepts_joins && (!connected || row.telegram_user_id === userId));
    return { accountName, userId, connected, acceptsJoins,
      ...(includeHealth && { restricted: row.restricted, lastSyncAt: row.synced_at?.toISOString() ?? '' }),
      ...(row.joined_count !== null && { joinedCount: Number(row.joined_count) }) };
  });
}

/** @param {import('pg').Pool} pool
 * @param {{connectedSessions(): readonly import('../../domain/session.ts').SessionIdentity[]}} monitor
 * @param {import('../../ports/accounts.ts').Participation} request */
export async function setSessionParticipation(pool, monitor, { accountName, enabled, expectedUserId }) {
  positiveId(expectedUserId);
  const session = monitor.connectedSessions().find(item => item.accountName === accountName);
  if (!session) throw unavailableAccount('session_offline');
  if (session.userId !== expectedUserId) throw failure('ABORTED');
  try {
    return await transaction(pool, async client => {
      if (enabled) {
        /** @type {import('pg').QueryResult<ParticipationCheck>} */
        const { rows: [state] } = await client.query(`SELECT pg_try_advisory_xact_lock(
          ${lockSql.account}) AS acquired,
          EXISTS (SELECT 1 FROM telegram_cleanup_runs WHERE account = $1 AND status IN ('queued', 'running')) AS cleaning,
          EXISTS (SELECT 1 FROM telegram_account_restrictions WHERE telegram_user_id = $2) AS restricted`,
        [accountName, expectedUserId]);
        if (!state) throw failure('UNAVAILABLE');
        if (state.restricted) throw unavailableAccount('telegram_restricted');
        if (state.cleaning) throw unavailableAccount('cleanup_running');
        if (!state.acquired) throw unavailableAccount('session_busy');
      }
      const result = await client.query(`
      INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins) VALUES ($1, $2, $3)
      ON CONFLICT (account) DO UPDATE SET accepts_joins = EXCLUDED.accepts_joins,
        join_capacity_reached = telegram_accounts.join_capacity_reached AND NOT EXCLUDED.accepts_joins
      WHERE telegram_accounts.telegram_user_id = EXCLUDED.telegram_user_id`,
      [accountName, expectedUserId, enabled]);
      if (!result.rowCount) throw unavailableAccount('identity_conflict');
      if (enabled) {
        await client.query(`UPDATE telegram_cleanup_runs SET joins_resumed_at = now()
          WHERE id = (SELECT id FROM telegram_cleanup_runs WHERE account = $1 ORDER BY id DESC LIMIT 1)
            AND status IN ('partial', 'failed') AND joins_resumed_at IS NULL`, [accountName]);
      }
      const [updated] = await listSessionInfo(client, [accountName], [session]);
      if (!updated) throw unavailableAccount('session_offline');
      return updated;
    });
  } catch (error) {
    if (errorCode(error) === '23505') throw unavailableAccount('identity_conflict');
    throw error;
  }
}
