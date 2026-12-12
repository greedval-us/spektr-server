import type { Pool, PoolClient } from 'pg';
import { lockSql } from '../../../db/lock-keys.js';
import { transaction } from '../../../db/pool.js';
import { coverLinklessTargets } from '../../targets/infrastructure/postgres/linkless-targets.js';
import { recheckImportedTargets } from '../../targets/infrastructure/postgres/target-coverage.js';
import { failure } from '../../../errors.js';
import { positiveId, requireAccountName } from '../../../request-validation.js';
import { invalidList, type Membership } from '../domain/membership.ts';
import type { MembershipPublisher } from '../ports/memberships.ts';

type Notifications = { onMembershipsChanged?: (accountName: string) => Promise<unknown> | void };

export function lockMembershipPublication(client: Pick<PoolClient, 'query'>, accountName: string) {
  return client.query(`SELECT pg_advisory_xact_lock(${lockSql.snapshot})`, [accountName]);
}

async function writeSnapshot(client: PoolClient, accountName: string, userId: string,
  memberships: readonly Membership[], startedAt: string | null) {
  // Updating this account row also serializes concurrent snapshot replacements.
  await client.query(`
    INSERT INTO telegram_membership_snapshots (account, telegram_user_id, synced_at, scan_started_at)
    VALUES ($1, $2, clock_timestamp(), coalesce($3::timestamptz, statement_timestamp()))
    ON CONFLICT (account) DO UPDATE SET telegram_user_id = EXCLUDED.telegram_user_id,
      synced_at = clock_timestamp(), scan_started_at = EXCLUDED.scan_started_at`, [accountName, userId, startedAt]);
  await client.query(`
    WITH incoming AS (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS m("chatId" bigint, title text, username text, kind text)
      WHERE NOT EXISTS (SELECT 1 FROM telegram_target_removals r JOIN telegram_membership_snapshots s
        ON s.account=r.account AND s.telegram_user_id=r.telegram_user_id
        WHERE r.account=$1 AND r.chat_id=m."chatId" AND r.finished_at >= s.scan_started_at)
    ), departed AS (
      DELETE FROM telegram_memberships m WHERE m.account = $1
        AND NOT EXISTS (SELECT 1 FROM incoming i WHERE i."chatId" = m.chat_id)
    )
    INSERT INTO telegram_memberships AS m (account, chat_id, title, username, kind)
    SELECT $1, "chatId", title, username, kind FROM incoming
    ON CONFLICT (account, chat_id) DO UPDATE
      SET title = EXCLUDED.title, username = EXCLUDED.username, kind = EXCLUDED.kind
      WHERE (m.title, m.username, m.kind) IS DISTINCT FROM (EXCLUDED.title, EXCLUDED.username, EXCLUDED.kind)`,
  [accountName, JSON.stringify(memberships)]);
}

async function wakeApproved(client: PoolClient, accountName: string, userId: string) {
  // Wake the owner of an accepted request as soon as its new snapshot is
  // published. The worker serializes the result with removals and aliases.
  await client.query(`UPDATE telegram_join_targets t SET next_join_at = greatest(now(), a.join_blocked_until)
    FROM telegram_membership_snapshots s JOIN telegram_memberships m USING (account)
    JOIN telegram_accounts a ON a.account = s.account AND a.telegram_user_id = s.telegram_user_id
    WHERE t.account = $1 AND t.status = 'awaiting_approval' AND t.chat_id = m.chat_id
      AND s.account = t.account AND s.telegram_user_id = $2
      AND s.scan_started_at >= coalesce(t.approval_requested_at,t.created_at)`, [accountName, userId]);
}

export function createMembershipPublisher(pool: Pool, { onMembershipsChanged }: Notifications = {}): MembershipPublisher {
  async function identify(accountName: string, userId: string) {
    requireAccountName(accountName, invalidList);
    positiveId(userId, invalidList);
    const result = await pool.query<{ started_at: string; removed: boolean }>(`
      WITH removed AS (
        DELETE FROM telegram_membership_snapshots WHERE account = $1 AND telegram_user_id <> $2 RETURNING 1
      )
      SELECT clock_timestamp()::text AS started_at, EXISTS (SELECT FROM removed) AS removed`, [accountName, userId]);
    const snapshot = result.rows[0];
    if (!snapshot) throw failure('UNAVAILABLE');
    if (snapshot.removed) await onMembershipsChanged?.(accountName);
    return snapshot.started_at;
  }

  async function replace(accountName: string, userId: string, memberships: readonly Membership[], startedAt: string | null = null) {
    requireAccountName(accountName, invalidList);
    positiveId(userId, invalidList);
    if (!Array.isArray(memberships)) throw failure('INVALID_ARGUMENT', invalidList);
    const published = await transaction(pool, async (client: PoolClient) => {
      await lockMembershipPublication(client, accountName);
      if (startedAt && (await client.query(`SELECT 1 FROM telegram_membership_snapshots
        WHERE account=$1 AND telegram_user_id=$2 AND last_conflict_exit_at >= $3::timestamptz`,
      [accountName, userId, startedAt])).rowCount) return false;
      await writeSnapshot(client, accountName, userId, memberships, startedAt);
      await coverLinklessTargets(client, accountName, userId);
      await wakeApproved(client, accountName, userId);
      await recheckImportedTargets(client, accountName);
      return true;
    });
    if (published) await onMembershipsChanged?.(accountName);
    return published;
  }

  return { identify, replace };
}
