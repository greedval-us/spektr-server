import type { Pool, PoolClient } from 'pg';
import { failure } from '../../../../errors.js';
import { lockSql } from '../../../../db/lock-keys.js';
import { transaction } from '../../../../db/pool.js';
import { chatsForTransfer, transferCoverage, type TransferCoverage,
  type OwnedTarget, type TransferChat } from '../../../targets/transfer.ts';

async function prepareRemoval(client: PoolClient, accountName: string) {
  await client.query(`SELECT pg_advisory_xact_lock(${lockSql.distribution})`);
  const lock = await client.query<{ acquired: boolean }>(`SELECT pg_try_advisory_xact_lock(
    ${lockSql.account}) AS acquired`, [accountName]);
  if (!lock.rows[0]?.acquired) throw failure('ABORTED');
  const cleanup = await client.query(`SELECT 1 FROM telegram_cleanup_runs
    WHERE account = $1 AND status IN ('queued', 'running')`, [accountName]);
  if (cleanup.rowCount) throw failure('FAILED_PRECONDITION');
}

async function excludePendingDepartures(client: PoolClient, accountName: string) {
  // A requested departure must never become a join on another account.
  // Retain an unfinished exit for this identity if its key is later restored.
  await client.query(`DELETE FROM telegram_memberships m USING telegram_target_removals r, telegram_membership_snapshots s
    WHERE m.account=$1 AND s.account=m.account AND r.account=s.account AND r.telegram_user_id=s.telegram_user_id
      AND r.chat_id=m.chat_id AND r.status <> 'removed'`, [accountName]);
  await client.query(`UPDATE telegram_target_removals SET status='remove_failed', failure_reason='identity_conflict'
    WHERE account=$1 AND status <> 'removed'`, [accountName]);
}

async function collectSessionChats(client: PoolClient, accountName: string) {
  const { rows: memberships } = await client.query<TransferChat>(`SELECT m.chat_id, m.title, lower(m.username COLLATE "C") AS username
    FROM telegram_memberships m JOIN telegram_membership_snapshots s USING (account)
    LEFT JOIN telegram_accounts a ON a.account = s.account
    WHERE m.account = $1 AND (a.account IS NULL OR a.telegram_user_id = s.telegram_user_id)
    ORDER BY m.chat_id`, [accountName]);
  const { rows: owned } = await client.query<OwnedTarget>(`SELECT t.chat_id, t.title, t.status, coalesce(
      s.scan_started_at > coalesce(t.membership_observed_at, t.created_at)
      AND (s.telegram_user_id <> a.telegram_user_id OR NOT EXISTS (
        SELECT 1 FROM telegram_memberships m WHERE m.account = t.account AND m.chat_id = t.chat_id)), false) AS departed
    FROM telegram_join_targets t JOIN telegram_accounts a USING (account)
    LEFT JOIN telegram_membership_snapshots s USING (account)
    WHERE t.account = $1 ORDER BY t.id FOR UPDATE OF t`, [accountName]);
  return chatsForTransfer(owned, memberships);
}

async function detachTargets(client: PoolClient, accountName: string) {
  await client.query(`UPDATE telegram_join_targets SET status = 'left', account = NULL,
    recheck_membership = false WHERE account = $1 AND chat_id IS NOT NULL`, [accountName]);
  await client.query("UPDATE telegram_join_targets SET account = NULL WHERE account = $1 AND status = 'failed'", [accountName]);
  const detached = await client.query<{ id: string }>(`UPDATE telegram_join_targets SET status = 'pending', account = NULL,
    next_join_at = now(), join_failures = 0, membership_observed_at = NULL, recheck_membership = false
    WHERE account = $1 RETURNING id`, [accountName]);
  return detached.rows.map(row => row.id);
}

async function deleteAccount(client: PoolClient, accountName: string) {
  await client.query('DELETE FROM telegram_membership_snapshots WHERE account = $1', [accountName]);
  await client.query('DELETE FROM telegram_cleanup_runs WHERE account = $1', [accountName]);
  await client.query('DELETE FROM telegram_accounts WHERE account = $1', [accountName]);
  // A later session can reuse this name. Preserve pre-identity diagnostics
  // for administrators without attributing them to its replacement.
  await client.query(`UPDATE server_logs SET account = NULL WHERE account = $1
    AND level IN ('warn','error') AND event IN ('telegram.login','telegram.connect')
    AND context->>'userId' IS NULL`, [accountName]);
}

export function removeSessionData(pool: Pool, accountName: string, remainingSessionNames: string[] | null = null,
  transfer: TransferCoverage<PoolClient> = transferCoverage) {
  const sessionNames = remainingSessionNames?.filter(name => name !== accountName) ?? null;
  return transaction(pool, async client => {
    await prepareRemoval(client, accountName);
    await excludePendingDepartures(client, accountName);
    const chats = await collectSessionChats(client, accountName);
    const detachedIds = await detachTargets(client, accountName);
    await deleteAccount(client, accountName);
    return transfer(client, { chats, detachedIds, sessionNames });
  });
}
