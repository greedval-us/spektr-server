import { CleanupLease } from './cleanup-lease.ts';
import { interrupted } from './cleanup-runs.ts';
import { lockSql } from '../../../../db/lock-keys.js';
import { transaction } from '../../../../db/pool.js';

/** @param {import('pg').Pool} pool */
export function createCleanupStore(pool) {
  /** @param {string | null} [accountName] */
  async function recover(accountName = null) {
    // Another server can own a live job. Use the same per-account lock as the join worker.
    await transaction(pool, async client => {
      /** @type {import('pg').QueryResult<{ id: string, account: string }>} */
      const { rows } = await client.query(`SELECT id, account FROM telegram_cleanup_runs WHERE status IN ('queued','running')
        AND confirmation_id IS NOT NULL AND ($1::text IS NULL OR account = $1)`, [accountName]);
      for (const row of rows) {
        /** @type {import('pg').QueryResult<{ acquired: boolean }>} */
        const lock = await client.query(`SELECT pg_try_advisory_xact_lock(${lockSql.account}) AS acquired`, [row.account]);
        if (lock.rows[0]?.acquired) await client.query(`
          UPDATE telegram_cleanup_runs SET status = 'partial', finished_at = now(), reason = $2
          WHERE id = $1 AND status IN ('queued','running')`, [row.id, interrupted]);
      }
    });
  }

  /** @param {string} accountName @param {string} userId @param {string} confirmationId @param {readonly import('./cleanup-runs.ts').CleanupPeer[]} dialogs */
  function begin(accountName, userId, confirmationId, dialogs) {
    return CleanupLease.acquire(pool, { accountName, userId, confirmationId, dialogs });
  }

  /** @param {string} accountName @param {string} [jobId]
   * @returns {Promise<import('../../ports/cleanup.ts').CleanupProgress>} */
  async function status(accountName, jobId) {
    /** @type {import('pg').QueryResult<Omit<import('../../ports/cleanup.ts').CleanupProgress, 'accountName'>>} */
    const result = await pool.query(`
      SELECT r.confirmation_id AS "jobId", r.status, r.reason, r.verified,
        r.remaining_dialogs AS "remainingDialogs", r.unresolved_requests AS "unresolvedRequests",
        greatest(0, ceil(extract(epoch FROM r.retry_at - now())))::int AS "retryAfterSeconds",
        count(d.peer_id)::int AS total, count(*) FILTER (WHERE d.status IN ('removed','left'))::int AS removed,
        count(*) FILTER (WHERE d.status = 'blocked')::int AS skipped, count(*) FILTER (WHERE d.status = 'failed')::int AS failed
      FROM (SELECT * FROM telegram_cleanup_runs WHERE account = $1 AND confirmation_id IS NOT NULL
        AND ($2::uuid IS NULL OR confirmation_id = $2) ORDER BY id DESC LIMIT 1) r
      LEFT JOIN telegram_cleanup_dialogs d ON d.cleanup_id = r.id
      GROUP BY r.confirmation_id,r.status,r.reason,r.verified,r.remaining_dialogs,r.unresolved_requests,r.retry_at`,
    [accountName, jobId || null]);
    return result.rows[0] ? { accountName, ...result.rows[0] } : { accountName, status: 'idle' };
  }
  return { begin, status, recover };
}
