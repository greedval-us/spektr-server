import { lockKeys } from '../../../../../db/lock-keys.js';
import { lockMembershipPublication } from '../../../../../db/membership-lock.ts';
import { withSessionLocks, type LockedConnection } from '../../../../../db/session-locks.ts';
import type { Pool } from 'pg';
import type { RemovalJob, RemovalStore } from '../../../ports/maintenance.ts';
import type { Session } from '../../../domain/target.ts';
import { transactionOnClient } from '../../../../../db/transaction-on-client.ts';

type Candidate = { id: string; account: string };
type Job = RemovalJob & Candidate;
type Run = (job: Job, store: RemovalStore, signal: AbortSignal) => Promise<void>;

async function complete(client: LockedConnection, job: Job, chatId: string) {
  await lockMembershipPublication(client, job.account);
  await client.query(`UPDATE telegram_target_removals SET status = 'removed', finished_at = clock_timestamp(),
    chat_id = $2 WHERE id = $1`, [job.id, chatId]);
  await client.query(`DELETE FROM telegram_memberships m USING telegram_membership_snapshots s
    WHERE m.account = $1 AND m.chat_id = $2 AND s.account = m.account AND s.telegram_user_id = $3`,
  [job.account, chatId, job.telegram_user_id]);
}

function removalStore(client: LockedConnection, job: Job): RemovalStore {
  return {
    saveChatId(chatId) {
      return client.query('UPDATE telegram_target_removals SET chat_id = $2 WHERE id = $1', [job.id, chatId]);
    },
    clearApproval() {
      return client.query('UPDATE telegram_target_removals SET check_approval = false WHERE id = $1', [job.id]);
    },
    complete(chatId) {
      return transactionOnClient(client, () => complete(client, job, chatId));
    },
    async reschedule({ status, delay, reason, blockAccount }) {
      if (blockAccount) {
        await client.query(`UPDATE telegram_accounts SET join_blocked_until = greatest(join_blocked_until, now() + $2 * interval '1 second')
          WHERE account = $1`, [job.account, delay]);
      }
      await client.query(`UPDATE telegram_target_removals SET status = $2, failure_reason = $4,
        next_attempt_at = now() + $3 * interval '1 second' WHERE id = $1`, [job.id, status, delay, reason]);
    },
  };
}

function tryRemoval(pool: Pool, candidate: Candidate, run: Run) {
  return withSessionLocks(pool, async (client, _lock, tryLock) => {
    if (!await tryLock(lockKeys.account(candidate.account))) return false;
    const { rows: [job] } = await client.query<Job>(`SELECT r.* FROM telegram_target_removals r WHERE r.id = $1
      AND r.account = $2 AND r.status='removing' AND r.next_attempt_at <= now() AND NOT EXISTS (
        SELECT 1 FROM telegram_accounts a WHERE a.account=r.account AND a.telegram_user_id=r.telegram_user_id
        AND a.join_blocked_until > now())`, [candidate.id, candidate.account]);
    if (!job) return false;
    await run(job, removalStore(client, job), client.signal);
    return true;
  });
}

export async function withNextRemoval(pool: Pool, online: Session[], run: Run) {
  // The advisory lock covers an entire account. Seek just its earliest due
  // job so a busy account, even with a long backlog, costs one lock attempt.
  const { rows } = await pool.query<Candidate>(`SELECT job.id, job.account
    FROM unnest($1::text[], $2::bigint[]) sessions(name,uid)
    LEFT JOIN telegram_accounts a ON a.account=sessions.name
    CROSS JOIN LATERAL (
      SELECT r.id, r.account, r.next_attempt_at FROM telegram_target_removals r
      WHERE r.account=sessions.name AND r.status='removing' AND r.next_attempt_at <= now()
        AND (r.telegram_user_id<>sessions.uid OR a.join_blocked_until IS NULL OR a.join_blocked_until <= now())
      ORDER BY r.next_attempt_at,r.id LIMIT 1
    ) job ORDER BY job.next_attempt_at, job.id`, [online.map(s => s.accountName), online.map(s => s.userId)]);
  for (const candidate of rows) {
    if (await tryRemoval(pool, candidate, run)) return true;
  }
  return false;
}
