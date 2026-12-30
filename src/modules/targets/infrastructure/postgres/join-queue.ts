import type { Allocation, Demand, Workload } from '../../domain/assignment-plan.ts';
import type { Pool, PoolClient } from 'pg';
import type { SqlConnection } from '../../../../db/session-locks.ts';
import type { Session, JoinWork } from '../../domain/target.ts';
import { JoinCandidates, type DueTarget, type EligibleAccount } from '../../domain/join-candidates.ts';
import { targetStatus } from '../../../../contracts/targets.js';
import { clearance } from '../../../../db/join-clearance.js';
import { lockSql } from '../../../../db/lock-keys.js';
import { joinWorkerSchedule } from '../../../../config/telegram.js';
import { transaction } from '../../../../db/pool.js';
import { reconcileReadyReimports } from './target-coverage.ts';

export { clearance };

export async function reserveJoinAttempt(client: SqlConnection, userId: string, intervalSeconds: number) {
  // Commit the next eligible time before the request can reach Telegram.
  const result = await client.query(`
    INSERT INTO telegram_join_pacing (telegram_user_id, next_attempt_at)
    VALUES ($1, clock_timestamp() + $2 * interval '1 second')
    ON CONFLICT (telegram_user_id) DO UPDATE SET next_attempt_at = clock_timestamp() + $2 * interval '1 second'
    WHERE telegram_join_pacing.next_attempt_at <= clock_timestamp()`, [userId, intervalSeconds]);
  return result.rowCount === 1;
}

export type Planning = {
  workload(name: string, userId: string): Workload | undefined;
  publish(name: string, userId: string, allocation: Allocation): void;
};

async function lockAccounts(client: PoolClient, names: string[], ids: string[], excluded: Set<string>, planning?: Planning) {
  await client.query(`
    INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins)
    SELECT name, id, true FROM unnest($1::text[], $2::bigint[]) AS online(name, id)
    ON CONFLICT DO NOTHING`, [names, ids]);
  const { rows } = await client.query<EligibleAccount>(`
    SELECT a.account AS "accountName", a.accepts_joins AS "acceptsJoins", a.join_capacity_reached AS "atCapacity",
      (SELECT count(*)::int FROM (
        SELECT m.chat_id FROM telegram_memberships m JOIN telegram_membership_snapshots s USING(account)
          WHERE m.account=a.account AND s.telegram_user_id=a.telegram_user_id
        UNION SELECT t.chat_id FROM telegram_join_targets t
          WHERE t.account=a.account AND t.status IN ('joined','already_member') AND t.chat_id IS NOT NULL
      ) owned) AS groups,
      (SELECT count(*)::int FROM telegram_memberships m JOIN telegram_membership_snapshots s USING(account)
        WHERE m.account=a.account AND s.telegram_user_id=a.telegram_user_id AND m.kind='channel') AS channels,
      (SELECT count(*)::int FROM telegram_join_targets t WHERE t.account=a.account
        AND t.status IN ('assigned','joining','awaiting_approval')) AS waiting,
      (SELECT floor(extract(epoch FROM now()-max(t.assigned_from_queue_at)))::int FROM telegram_join_targets t
        WHERE t.account=a.account) AS "secondsSinceJoin",
      coalesce(p.next_attempt_at > now(), false) AS paced,
      EXISTS (SELECT 1 FROM telegram_account_restrictions r WHERE r.telegram_user_id = a.telegram_user_id) AS restricted
    FROM telegram_accounts a
    JOIN unnest($1::text[], $2::bigint[]) AS online(name, id)
      ON a.account = online.name AND a.telegram_user_id = online.id
    LEFT JOIN telegram_join_pacing p ON p.telegram_user_id = a.telegram_user_id
    WHERE (a.join_blocked_until IS NULL OR a.join_blocked_until <= now()) AND ${clearance}
    ORDER BY a.account
    FOR UPDATE OF a`, [names, ids]);
  const { rows: [demand] } = await client.query<Demand>(`
    SELECT count(*)::int AS pending,
      coalesce(extract(epoch FROM now()-min(next_join_at))::int,0) AS "oldestSeconds",
      coalesce(floor(extract(epoch FROM now()-greatest((SELECT max(assigned_from_queue_at) FROM telegram_join_targets),
        (SELECT reserved_at FROM telegram_admission_clock))))::int,2147483647) AS "secondsSinceAssignment"
    FROM telegram_join_targets WHERE status='pending' AND next_join_at <= now()`);
  const identities = new Map(names.map((name,i) => [name,ids[i]!]));
  for (const row of rows) {
    const load = planning?.workload(row.accountName, identities.get(row.accountName)!);
    if (load) row.workload = load;
  }
  const candidates = new JoinCandidates(rows, excluded, demand);
  const byName = new Map(rows.map(row => [row.accountName,row]));
  for (const [name,id] of identities) {
    const row = byName.get(name);
    const reason = excluded.has(name) ? 'syncing' : !row || row.atCapacity || row.restricted ? 'restricted' : 'paused';
    planning?.publish(name,id,candidates.plan.allocations.get(name) ?? {load:0,planned:0,reason});
  }
  return candidates;
}

async function lockDueTarget(client: PoolClient, candidates: JoinCandidates, names: string[], preferApproval: boolean, ready: () => boolean) {
  const { joinAccounts, approvalAccounts, canCheckNewTargets } = candidates;
  if (!approvalAccounts.length) return;
  // Paced accounts can still inspect their own outstanding applications.
  if (!canCheckNewTargets) return lockApproval(client, approvalAccounts);
  const { rows: [due] } = await client.query<DueTarget>(`
    SELECT t.id, t.account, t.status FROM telegram_join_targets t LEFT JOIN telegram_accounts a ON a.account = t.account
    WHERE t.next_join_at <= now() AND ((t.status = 'awaiting_approval' AND t.account = ANY($3::text[]))
      OR (t.status IN ('pending', 'assigned', 'joining') AND (
      (t.status = 'pending' AND $4) OR t.account = ANY($1::text[]) OR (
        t.status = 'assigned' AND $4 AND (NOT a.accepts_joins OR NOT (t.account = ANY($2::text[])))
        AND NOT a.join_capacity_reached AND (a.join_blocked_until IS NULL OR a.join_blocked_until <= now())
      )
    ))) ORDER BY ((t.status = 'awaiting_approval') = $5::boolean) DESC, t.next_join_at, t.id
    LIMIT 1 FOR UPDATE OF t SKIP LOCKED`, [joinAccounts, names, approvalAccounts, candidates.canAssignPending, preferApproval]);
  if (!due || due.status === targetStatus.awaitingApproval || ready()) return due;
  return lockApproval(client, approvalAccounts);
}

async function lockApproval(client: PoolClient, approvalAccounts: readonly string[]) {
  const { rows } = await client.query<DueTarget>(`
    SELECT id, account, status FROM telegram_join_targets WHERE status = 'awaiting_approval'
      AND next_join_at <= now() AND account = ANY($1::text[])
    ORDER BY next_join_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`, [approvalAccounts]);
  return rows[0];
}

export async function reserveNextTarget(pool: Pool, connectedSessions: () => Session[],
  isReadyForAssignment: (sessions: Session[]) => boolean, assignmentProbes?: (online: Session[]) => Session[] | null,
  planning?: Planning, preferApproval = true): Promise<JoinWork | null> {
  if (!connectedSessions().length) return null;
  return transaction(pool, async client => {
    // Serialize load calculations and assignments. Release before any Telegram I/O.
    const election = await client.query<{ won: boolean }>(`
      SELECT pg_try_advisory_xact_lock(${lockSql.distribution}) AS won`);
    if (!election.rows[0]?.won) return null;
    const sessions = connectedSessions();
    if (!sessions.length) return null;
    const names = sessions.map(session => session.accountName);
    const ids = sessions.map(session => session.userId);
    // An import can commit its recheck flag just after a scan published its results.
    const deferred = await client.query<{ account: string }>(
      'SELECT DISTINCT account FROM telegram_join_targets WHERE recheck_membership AND account IS NOT NULL');
    if (deferred.rowCount && isReadyForAssignment(sessions)) {
      await reconcileReadyReimports(client, deferred.rows.map(row => row.account));
    }
    const probes = assignmentProbes?.(sessions);
    const candidates = await lockAccounts(client, names, ids, new Set(probes?.map(s => s.accountName)), planning);
    const due = await lockDueTarget(client, candidates, names, preferApproval, () =>
      assignmentProbes ? probes != null : isReadyForAssignment(sessions));
    const work = due && candidates.assign(due);
    if (!work) return null;
    // Lease the check only. The selected reader may discover that another
    // account already owns the chat, or that membership is still unknown.
    await client.query(`
      UPDATE telegram_join_targets SET next_join_at = now() + $2 * interval '1 second' WHERE id = $1`,
    [work.id, joinWorkerSchedule.reservationSeconds]);
    if (candidates.plan.limited && work.previousAccount !== work.accountName) {
      await client.query(`INSERT INTO telegram_admission_clock (reserved_at) VALUES (clock_timestamp())
        ON CONFLICT (singleton) DO UPDATE SET reserved_at=excluded.reserved_at`);
    }
    return work;
  });
}
