import { reconcileGroupAccess } from '../../../db/group-access.ts';
import type { Pool, PoolClient } from 'pg';
import { lockMembershipPublication } from '../../../db/membership-lock.ts';
import { recoverJoinedReplies } from '../../../db/joined-replies.ts';
import { unconfirmedApproval } from '../../../db/reply-access.ts';
import { transaction } from '../../../db/pool.js';
import { failure } from '../../../errors.js';
import { positiveId, requireAccountName } from '../../../request-validation.js';
import { invalidList, type Membership } from '../domain/membership.ts';
import type { MembershipPublisher } from '../ports/memberships.ts';

export type Notifications = { onMembershipsChanged?: (accountName: string) => Promise<unknown> | void };
type ApplySnapshot = (client: PoolClient, accountName: string, userId: string) => Promise<void>;

async function writeSnapshot(client: PoolClient, accountName: string, userId: string,
  memberships: readonly Membership[], startedAt: string | null) {
  // A chat may already appear in a scan that predates the application. The first
  // post-request scan must still wake its replies, even when no title changed.
  // The outer SELECT sees the previous snapshot, not the CTE's writes.
  const approvals = await client.query<{ chat_id: string }>(`
    WITH published AS (
      INSERT INTO telegram_membership_snapshots (account, telegram_user_id, synced_at, scan_started_at)
      VALUES ($1, $2, clock_timestamp(), coalesce($3::timestamptz, statement_timestamp()))
      ON CONFLICT (account) DO UPDATE SET telegram_user_id = EXCLUDED.telegram_user_id,
        synced_at = clock_timestamp(), scan_started_at = EXCLUDED.scan_started_at
      RETURNING scan_started_at
    )
    SELECT t.chat_id::text FROM telegram_join_targets t JOIN telegram_accounts a USING(account)
    CROSS JOIN published p
    WHERE a.account=$1 AND a.telegram_user_id=$2 AND t.chat_id IS NOT NULL
      AND p.scan_started_at>=coalesce(t.approval_requested_at,t.created_at)
      AND ${unconfirmedApproval}
      AND EXISTS (SELECT FROM telegram_memberships m WHERE m.account=t.account AND m.chat_id=t.chat_id)`,
  [accountName, userId, startedAt]);
  const joined = await client.query<{ chat_id: string }>(`
    WITH incoming AS (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS m("chatId" bigint, title text, username text, kind text)
      WHERE NOT EXISTS (SELECT 1 FROM telegram_target_removals r JOIN telegram_membership_snapshots s
        ON s.account=r.account AND s.telegram_user_id=r.telegram_user_id
        WHERE r.account=$1 AND r.chat_id=m."chatId" AND r.finished_at >= s.scan_started_at)
    ), departed AS (
      DELETE FROM telegram_memberships m WHERE m.account = $1
        AND NOT EXISTS (SELECT 1 FROM incoming i WHERE i."chatId" = m.chat_id)
    ), changed AS (
      INSERT INTO telegram_memberships AS m (account, chat_id, title, username, kind)
      SELECT $1, "chatId", title, username, kind FROM incoming
      ON CONFLICT (account, chat_id) DO UPDATE
        SET title = EXCLUDED.title, username = EXCLUDED.username, kind = EXCLUDED.kind
        WHERE (m.title, m.username, m.kind) IS DISTINCT FROM (EXCLUDED.title, EXCLUDED.username, EXCLUDED.kind)
      RETURNING m.chat_id
    )
    -- The outer read sees the snapshot before the write, excluding title changes.
    SELECT chat_id::text FROM changed c WHERE NOT EXISTS
      (SELECT 1 FROM telegram_memberships previous WHERE previous.account=$1 AND previous.chat_id=c.chat_id)`,
  [accountName, JSON.stringify(memberships)]);
  // A scan that started before cleanup cannot reopen a departed chat.
  const restored = await client.query<{ chat_id: string }>(`
    DELETE FROM telegram_reply_archives x USING telegram_membership_snapshots s
      JOIN telegram_accounts a USING(account,telegram_user_id) JOIN telegram_memberships m USING(account)
    WHERE x.telegram_user_id=$2 AND s.account=$1 AND s.telegram_user_id=x.telegram_user_id
      AND s.scan_started_at>x.archived_at AND m.account=s.account AND m.chat_id=x.chat_id
      AND NOT EXISTS (SELECT FROM telegram_unavailable_groups g WHERE g.telegram_user_id=x.telegram_user_id
        AND g.chat_id=x.chat_id AND g.archived_at IS NOT NULL AND g.last_checked_at>=s.scan_started_at)
    RETURNING x.chat_id::text`, [accountName, userId]);
  return [...new Set([...joined.rows, ...approvals.rows, ...restored.rows].map(row => row.chat_id))];
}

export function createMembershipPublisher(pool: Pool, applySnapshot: ApplySnapshot,
  { onMembershipsChanged }: Notifications = {}): MembershipPublisher {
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
      // A slow, older scan cannot undo a confirmed return or delete its settings.
      if (startedAt && (await client.query(`SELECT 1 FROM telegram_membership_snapshots
        WHERE account=$1 AND telegram_user_id=$2
          AND (last_conflict_exit_at >= $3::timestamptz OR scan_started_at > $3::timestamptz)`,
      [accountName, userId, startedAt])).rowCount) return false;
      const joined = await writeSnapshot(client, accountName, userId, memberships, startedAt);
      await applySnapshot(client, accountName, userId);
      if (joined.length) await recoverJoinedReplies(client, accountName, userId, joined);
      // Restore suspended markers last, keeping their original retry times and revisions.
      await reconcileGroupAccess(client, accountName, userId);
      return true;
    });
    if (published) await onMembershipsChanged?.(accountName);
    return published;
  }

  return { identify, replace };
}
