import { databaseTimeouts } from '../config/database.js';
import { transaction } from './pool.js';

const accountLock = "hashtextextended(current_schema() || ':spektr-account:' || $1::text, 0)";
const interrupted = 'Очистка прервана. Проверьте диалоги перед повторной очисткой.';

export function createCleanupStore(pool) {
  async function recover(accountName = null) {
    // Another server can own a live job. Use the same per-account lock as the join worker.
    await transaction(pool, async client => {
      const { rows } = await client.query(`SELECT id, account FROM telegram_cleanup_runs WHERE status IN ('queued','running')
        AND confirmation_id IS NOT NULL AND ($1::text IS NULL OR account = $1)`, [accountName]);
      for (const row of rows) {
        const lock = await client.query(`SELECT pg_try_advisory_xact_lock(${accountLock}) AS acquired`, [row.account]);
        if (lock.rows[0].acquired) await client.query(`
          UPDATE telegram_cleanup_runs SET status = 'partial', finished_at = now(), reason = $2
          WHERE id = $1 AND status IN ('queued','running')`, [row.id, interrupted]);
      }
    });
  }

  async function begin(accountName, userId, confirmationId, dialogs) {
    const client = await pool.connect();
    let lost = false;
    let acquired = false;
    const onError = () => { lost = true; };
    client.on('error', onError);
    client.on('end', onError);
    async function release() {
      try {
        if (!lost && acquired) await client.query(`SELECT pg_advisory_unlock(${accountLock})`, [accountName]);
      } catch { lost = true; }
      client.removeListener('error', onError);
      client.removeListener('end', onError);
      client.release(lost);
    }
    try {
      await client.query('BEGIN');
      // Bound waiting for a join that started before the operator confirmed.
      await client.query("SELECT set_config('lock_timeout', $1, true)", [databaseTimeouts.cleanupLockMs + 'ms']);
      await client.query(`SELECT pg_advisory_lock(${accountLock})`, [accountName]);
      acquired = true;
      const identity = await client.query(`
        INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins) VALUES ($1, $2, false)
        ON CONFLICT (account) DO UPDATE SET accepts_joins = false
          WHERE telegram_accounts.telegram_user_id = EXCLUDED.telegram_user_id
        RETURNING account`, [accountName, userId]);
      if (!identity.rowCount) throw Object.assign(new Error(), { code: 'FAILED_PRECONDITION' });
      // An abandoned job from a disconnected DB session cannot own this lock any more.
      await client.query(`UPDATE telegram_cleanup_runs SET status = 'partial', finished_at = now(), reason = $2
        WHERE account = $1 AND status IN ('queued','running')`, [accountName, interrupted]);
      const run = await client.query(`INSERT INTO telegram_cleanup_runs (account,confirmation_id,status)
        VALUES ($1,$2,'running') RETURNING id`, [accountName, confirmationId]);
      const id = run.rows[0].id;
      await client.query(`INSERT INTO telegram_cleanup_dialogs (cleanup_id,peer_id,kind)
        SELECT $1, * FROM unnest($2::bigint[], $3::text[])`, [id, dialogs.map(d => d.peerId), dialogs.map(d => d.kind)]);
      await client.query(`UPDATE telegram_join_targets SET status = 'pending', account = NULL, next_join_at = now()
        WHERE account = $1 AND status = 'assigned'`, [accountName]);
      await client.query('COMMIT');
      return {
        check() { if (lost) throw Object.assign(new Error(), { code: 'UNAVAILABLE' }); },
        async record(peerId, result, code) {
          await client.query(`UPDATE telegram_cleanup_dialogs SET status = $3, error_code = $4
            WHERE cleanup_id = $1 AND peer_id = $2`, [id, peerId, result, code || null]);
        },
        async finish({ live, reason, retryAfterSeconds, incomplete }) {
          await client.query('BEGIN');
          try {
            if (live) {
              const groups = live.filter(d => d.kind !== 'private').map(d => d.peerId);
              await client.query(`UPDATE telegram_join_targets t SET status = 'left', recheck_membership = false
                WHERE account = $1 AND chat_id IS NOT NULL AND NOT (chat_id = ANY($2::bigint[]))
                  AND (status IN ('joined','already_member') OR (status IN ('joining','awaiting_approval')
                    AND EXISTS (SELECT 1 FROM telegram_cleanup_dialogs d WHERE d.cleanup_id = $3
                      AND d.peer_id = t.chat_id AND d.status = 'left')))`, [accountName, groups, id]);
            }
            const pending = await client.query(`SELECT count(*)::int AS n FROM telegram_join_targets
              WHERE account = $1 AND status IN ('joining','awaiting_approval')`, [accountName]);
            const unresolved = pending.rows[0].n;
            const succeeded = live?.length === 0 && !unresolved && !incomplete;
            await client.query(`UPDATE telegram_cleanup_runs SET finished_at = now(),
              status = $2, verified = $3, remaining_dialogs = $4, unresolved_requests = $5, reason = $6,
              retry_at = CASE WHEN $7::int > 0 THEN now() + $7 * interval '1 second' END WHERE id = $1`,
            [id, succeeded ? 'succeeded' : 'partial', Boolean(live), live?.length ?? 0, unresolved,
              reason || (unresolved ? 'Остались незавершённые заявки на вступление.' : ''), retryAfterSeconds || 0]);
            if (retryAfterSeconds > 0) {
              await client.query(`UPDATE telegram_accounts a SET join_blocked_until = greatest(a.join_blocked_until, c.retry_at)
                FROM telegram_cleanup_runs c WHERE c.id = $1 AND a.account = c.account`, [id]);
            }
            await client.query('COMMIT');
          } catch (error) { await client.query('ROLLBACK'); throw error; }
        },
        release,
      };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { lost = true; }
      await release();
      if (error.code === '55P03' || error.code === '23505') throw Object.assign(new Error(), { code: 'ABORTED' });
      throw error;
    }
  }

  async function status(accountName, jobId) {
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
