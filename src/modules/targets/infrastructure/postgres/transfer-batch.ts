import type { PoolClient } from 'pg';
import { targetStatus } from '../../../../contracts/targets.js';
import { lockSql } from '../../../../db/lock-keys.js';
import { failure } from '../../../../errors.js';
import { independentTransfers, type TransferChat, type TransferTarget } from '../../domain/transfer.ts';
import type { TransferCounts } from '../../ports/transfer.ts';
import { snapshotOwners } from './target-coverage.ts';

type Connection = Pick<PoolClient, 'query'>;
type Batch = ReturnType<typeof independentTransfers>;
type Owner = Awaited<ReturnType<typeof snapshotOwners>>[number];
type Written = Pick<TransferTarget, 'id' | 'chat_id' | 'status'> & { chat_id: string };

export async function lockTransferTargets(client: Connection, chats: TransferChat[]) {
  const known = await client.query<TransferTarget>(`SELECT * FROM telegram_join_targets
    WHERE chat_id = ANY($1::bigint[]) OR (target_kind = 'username' AND target_value = ANY($2::text[]))
    ORDER BY id FOR UPDATE`, [chats.map(chat => chat.chat_id), chats.map(chat => chat.username).filter(Boolean)]);
  // A worker releases its row lock while talking to Telegram but retains the
  // advisory lock through the result write, possibly under a different account.
  if (known.rowCount) {
    const busy = await client.query(`SELECT 1 FROM unnest($1::bigint[]) ids(id)
      WHERE NOT pg_try_advisory_xact_lock(${lockSql.targetId}) LIMIT 1`, [known.rows.map(row => row.id)]);
    if (busy.rowCount) throw failure('ABORTED');
  }
  return known.rows;
}

async function writeTargets(client: Connection, batch: Batch) {
  const { rows } = await client.query<Written>(`
    WITH batch AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb)
        AS b(id bigint, chat_id bigint, title text, kind text, value text, status text)
    ), restored AS (
      UPDATE telegram_join_targets t SET status = b.status, title = b.title, membership_observed_at = NULL,
        recheck_membership = false, next_join_at = now(), join_failures = 0
      FROM batch b WHERE t.id = b.id RETURNING t.id, t.chat_id, t.status
    ), added AS (
      INSERT INTO telegram_join_targets (target_kind, target_value, chat_id, title, status)
      SELECT kind, value, chat_id, title, status FROM batch WHERE id IS NULL
      ON CONFLICT DO NOTHING RETURNING id, chat_id, status
    )
    SELECT * FROM restored UNION ALL SELECT * FROM added`, [JSON.stringify(batch)]);
  return rows;
}

// Two unregistered aliases of the same Telegram identity cannot both register.
// Resolve those peers in the original order, just like any other alias conflict.
function ambiguousOwners(owners: Owner[]) {
  const ambiguous = new Set<string>();
  for (const group of Map.groupBy(owners, row => row.user_id).values()) {
    if (group.some(owner => owner.account !== group[0]?.account)) {
      for (const owner of group) ambiguous.add(owner.chat_id);
    }
  }
  return ambiguous;
}

async function coverShared(client: Connection, written: Written[], owners: Owner[]) {
  const ids = new Map(written.map(row => [row.chat_id, row.id]));
  const selected = owners.filter(owner => ids.has(owner.chat_id));
  if (!selected.length) return new Set<string>();
  const registrations = new Map(selected.filter(row => !row.registered).map(row => [row.account, row.user_id]));
  if (registrations.size) {
    await client.query(`
      INSERT INTO telegram_accounts (account, telegram_user_id, accepts_joins)
      SELECT s.account, s.telegram_user_id, true FROM telegram_membership_snapshots s
      JOIN unnest($1::text[], $2::bigint[]) u(account, user_id)
        ON s.account = u.account AND s.telegram_user_id = u.user_id
      ORDER BY s.account COLLATE "C" FOR KEY SHARE OF s
      ON CONFLICT DO NOTHING`, [[...registrations.keys()], [...registrations.values()]]);
  }
  // Check both identity keys and membership again after a registration race.
  // Keep the exact PostgreSQL timestamp for subsequent departure checks.
  const { rows } = await client.query<{ chat_id: string }>(`
    UPDATE telegram_join_targets t SET account = a.account, status = 'already_member',
      membership_observed_at = s.synced_at
    FROM jsonb_to_recordset($1::jsonb) AS b(id bigint, chat_id bigint, account text, user_id bigint)
    JOIN telegram_accounts a ON a.account = b.account AND a.telegram_user_id = b.user_id
    JOIN telegram_membership_snapshots s ON s.account = b.account AND s.telegram_user_id = b.user_id
    JOIN telegram_memberships m ON m.account = b.account AND m.chat_id = b.chat_id
    WHERE t.id = b.id AND t.chat_id = b.chat_id AND t.account IS NULL AND t.status IN ('pending', 'needs_invite')
    RETURNING t.chat_id`, [JSON.stringify(selected.map(row => ({ ...row, id: ids.get(row.chat_id) })))]);
  return new Set(rows.map(row => row.chat_id));
}

export async function transferIndependentChats(client: Connection, chats: TransferChat[], counts: TransferCounts,
  sessionNames: string[] | null) {
  if (!chats.length) return [];
  const batch = independentTransfers(chats, await lockTransferTargets(client, chats));
  if (!batch.length) return chats;
  const owners = sessionNames?.length === 0 ? [] : await snapshotOwners(client, batch.map(row => row.chat_id), sessionNames);
  const ambiguous = ambiguousOwners(owners);
  const written = await writeTargets(client, batch.filter(row => !ambiguous.has(row.chat_id)));
  const covered = await coverShared(client, written, owners);
  const done = new Set<string>();
  for (const row of written) {
    done.add(row.chat_id);
    if (covered.has(row.chat_id)) counts.coveredCount++;
    else if (row.status === targetStatus.needsInvite) counts.needsInviteCount++;
    else counts.queuedCount++;
  }
  // An import that won a unique key race also needs a fresh read under lock.
  return chats.filter(chat => !done.has(chat.chat_id));
}
